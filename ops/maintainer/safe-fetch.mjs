// safe-fetch.mjs — reads a public web page that somebody else chose.
//
// The address comes from a stranger, so every hop is checked:
//   - https on port 443 only, a real host name (no bare IP), no user:password;
//   - the name is resolved HERE, every address must be public, and the
//     connection goes to that same address (a second DNS answer cannot differ);
//   - redirects are followed by hand, at most 4, each checked the same way;
//   - one deadline for everything, and a size limit on the UNPACKED body;
//   - text only. Nothing is run, no cookies are kept or sent, no referrer.
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const USER_AGENT = "Mozilla/5.0 (compatible; page-check/1.0)";
export const LIMITS = { redirects: 4, bytes: 2_000_000, ms: 25_000, gapMs: 2_000 };

const blocked4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ["168.63.129.16", 32], // a cloud provider's host service, on a public-looking address
]) blocked4.addSubnet(net, bits, "ipv4");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6"); // the only range in public use; loopback, private, link-local and mapped IPv4 are outside
const blocked6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) blocked6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(ip) {
  if (typeof ip !== "string" || ip.includes("%")) return false;
  const v = isIP(ip);
  if (v === 4) return !blocked4.check(ip, "ipv4");
  if (v === 6) return global6.check(ip, "ipv6") && !blocked6.check(ip, "ipv6");
  return false;
}

/** `code` is stable: bad-url, private-address, no-such-host, dns, redirects, other-host, timeout, type, network. */
export class FetchError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new FetchError("bad-url", "not a web address"); }
  if (u.protocol !== "https:") throw new FetchError("bad-url", "not an https address");
  if (u.port !== "") throw new FetchError("bad-url", "an unusual port");
  if (u.username || u.password) throw new FetchError("bad-url", "a user name in the address");
  const host = u.hostname.replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, "")) || !host.includes(".")) throw new FetchError("bad-url", "not a public host name");
  u.hostname = host;
  u.hash = "";
  return u;
}

const UNPACK = new Map([["identity", null], ["", null], ["gzip", createGunzip], ["x-gzip", createGunzip], ["deflate", createInflate], ["br", createBrotliDecompress]]);
const TEXT = /^(text\/(html|plain)|application\/(xhtml\+xml|json|rdap\+json))$/;

function decode(bytes, contentType) {
  const label = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]+)/i.exec(bytes.subarray(0, 4096).toString("latin1"))?.[1]
    ?? "utf-8";
  try { return new TextDecoder(label).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

/**
 * @returns get(url, {hosts}) → {url, status, body, truncated}. `hosts`: redirects may only
 * end on these names. `resolve`, `request` and `sleep` are for the tests; the program passes none.
 */
export function createFetcher({ resolve = (h) => dnsLookup(h, { all: true, verbatim: true }), request = https.request, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), limits = {} } = {}) {
  const lim = { ...LIMITS, ...limits };
  const lastAt = new Map(); // host → when it was last asked

  async function pinned(host, signal) {
    let found;
    try {
      found = await Promise.race([resolve(host), new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }))]);
    } catch (e) {
      if (signal.aborted) throw e;
      throw e?.code === "ENOTFOUND" ? new FetchError("no-such-host", "the host name does not exist") : new FetchError("dns", "the host name could not be looked up");
    }
    if (!found.length) throw new FetchError("dns", "the host name has no address");
    // One bad address spoils all: a name that mixes public and private ones is a trick.
    if (!found.every((a) => isPublicAddress(a.address))) throw new FetchError("private-address", "the host name points to an address that is not public");
    return found.find((a) => isIP(a.address) === 4) ?? found[0];
  }

  function once(u, ip, signal) {
    return new Promise((ok, no) => {
      const family = isIP(ip);
      const req = request({
        host: u.hostname, servername: u.hostname, port: 443, path: u.pathname + u.search, method: "GET",
        agent: false, signal,
        lookup: (_h, o, cb) => (o?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family)),
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/json;q=0.9,text/plain;q=0.8", "accept-language": "fa,en;q=0.8", "accept-encoding": "identity" },
      }, (res) => {
        const status = res.statusCode;
        const done = (v) => { ok(v); req.destroy(); };
        const fail = (e) => { no(e); req.destroy(); };
        res.on("error", fail);
        if ([301, 302, 303, 307, 308].includes(status)) return done({ status, location: res.headers.location ?? "" });
        const contentType = String(res.headers["content-type"] ?? "");
        if (!TEXT.test(contentType.split(";")[0].trim().toLowerCase())) {
          if (status >= 400) return done({ status, body: "", truncated: false });
          return fail(new FetchError("type", "the answer is not a text page"));
        }
        const enc = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
        if (!UNPACK.has(enc)) return fail(new FetchError("type", "the answer is packed in an unknown way"));
        const unpack = UNPACK.get(enc);
        const body = unpack ? res.pipe(unpack()) : res;
        const parts = [];
        let size = 0;
        const end = (truncated) => done({ status, body: decode(Buffer.concat(parts), contentType), truncated });
        body.on("data", (c) => {
          if (size >= lim.bytes) return;
          parts.push(c.subarray(0, lim.bytes - size));
          size += c.length;
          if (size > lim.bytes) { end(true); body.destroy(); }
        });
        body.on("end", () => end(false));
        body.on("error", fail);
      });
      req.on("error", no);
      req.end();
    });
  }

  return async function get(raw, { hosts } = {}) {
    let u = checkUrl(raw);
    const signal = AbortSignal.timeout(lim.ms);
    try {
      for (let hop = 0; ; hop++) {
        if (hosts && !hosts.includes(u.hostname)) throw new FetchError("other-host", "sent on to another site");
        const wait = (lastAt.get(u.hostname) ?? -Infinity) + lim.gapMs - Date.now();
        if (wait > 0) await sleep(wait);
        lastAt.set(u.hostname, Date.now());
        const { address } = await pinned(u.hostname, signal);
        const r = await once(u, address, signal);
        if (r.location === undefined) return { url: u.href, ...r };
        if (hop >= lim.redirects) throw new FetchError("redirects", "too many redirects");
        let next;
        try { next = new URL(r.location, u).href; } catch { throw new FetchError("bad-url", "sent on to something that is not a web address"); }
        u = checkUrl(next);
      }
    } catch (e) {
      if (e instanceof FetchError) throw e;
      if (signal.aborted) throw new FetchError("timeout", "no answer in time");
      // Never the raw error: it can carry addresses of our own network.
      throw new FetchError("network", "the connection failed");
    }
  };
}
