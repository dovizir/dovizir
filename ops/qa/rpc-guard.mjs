#!/usr/bin/env node
/**
 * rpc-guard — the public face of the qa anvil.
 *
 * Caddy sends qa.dovizir.com/_rpc → :8545 (this guard) → anvil on a private
 * port. Only what a real chain would accept from a stranger passes: reads and
 * already-signed raw transactions. Cheat methods (reset, time travel, balances)
 * and node-side signing with anvil's UNLOCKED accounts (maintainer, sarraf) are
 * refused. Operators use the private anvil port directly.
 *
 *   GUARD_PORT=8545 UPSTREAM=http://127.0.0.1:8645 node ops/qa/rpc-guard.mjs
 */
import http from "node:http";
import { fileURLToPath } from "node:url";

const ALLOWED = new Set([
  "eth_chainId", "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_gasPrice",
  "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBalance", "eth_getCode",
  "eth_getStorageAt", "eth_getTransactionCount", "eth_getTransactionByHash",
  "eth_getTransactionReceipt", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_getLogs", "eth_sendRawTransaction", "eth_syncing", "eth_accounts",
  "net_version", "web3_clientVersion",
]);

export function isAllowedMethod(method) {
  return typeof method === "string" && ALLOWED.has(method);
}

const refusal = (id, method) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code: -32601, message: `method not available on the public qa RPC: ${method}` },
});

/** → { forward: true } | { forward: false, response } */
export function guardBody(body) {
  if (Array.isArray(body)) {
    if (body.length === 0) return { forward: false, response: refusal(null, "(empty batch)") };
    if (body.every((c) => c && isAllowedMethod(c.method))) return { forward: true };
    return { forward: false, response: body.map((c) => refusal(c?.id, c?.method)) };
  }
  if (body && typeof body === "object") {
    return isAllowedMethod(body.method)
      ? { forward: true }
      : { forward: false, response: refusal(body.id, body.method) };
  }
  return { forward: false, response: refusal(null, "(malformed)") };
}

/**
 * Token bucket per key (client IP, and "*" for the whole proxy). Refills at
 * `perMin`/minute up to `burst`. take(key, n) → true if n tokens were spent.
 * Bounded: at most `maxKeys` buckets; when full, the stalest bucket is dropped
 * (a dropped bucket only ever restarts FULL, so no real client is locked out).
 */
export function makeLimiter({ perMin, burst, maxKeys = 50_000, now = () => Date.now() }) {
  const buckets = new Map();
  const rate = perMin / 60_000;
  return {
    take(key, n = 1) {
      const t = now();
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
        b = { tokens: burst, at: t };
      } else buckets.delete(key); // re-insert below: Map order = recency
      b.tokens = Math.min(burst, b.tokens + (t - b.at) * rate);
      b.at = t;
      buckets.set(key, b);
      if (b.tokens < n) return false;
      b.tokens -= n;
      return true;
    },
  };
}

/**
 * The fairness key of a client IP (rc4): its /24 for IPv4 (also IPv4-mapped
 * IPv6), its /48 for IPv6. An attacker's addresses cluster (one VPS range,
 * one cloud /24, one IPv6 allocation: a /64 alone holds 2^64 addresses), so
 * the fair limiter counts a whole subnet as ONE client.
 */
export function subnetOf(ip) {
  const s = String(ip ?? "").trim().toLowerCase();
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(s);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (!s.includes(":") || !/^[0-9a-f:]+$/.test(s)) return s || "?";
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (groups.length !== 8 || groups.some((g) => g.length > 4)) return s;
  return `${groups.slice(0, 3).map((g) => parseInt(g || "0", 16).toString(16)).join(":")}::/48`;
}

/**
 * Fair-share limiter for ONE lane of `perMin` calls/minute shared by many
 * clients (keys: subnets). rc4: a single global bucket let ~5 IPs at the per-IP
 * limit drain it and refuse every member; here a heavy client cannot.
 *
 *   - the lane's bucket G: refills at perMin, holds `burst` (20 s of capacity);
 *   - while G is at least half full (UNCONTENDED) any call is admitted;
 *   - below half (CONTENDED) a call is admitted only from a client within its
 *     fair share: each client has its own bucket refilling at
 *     headroom * perMin / active (active = clients seen in the last minute),
 *     holding 10 s of that share (at least 1 call). A client also spends its
 *     own bucket while uncontended, so the heavy hitters are the ones empty
 *     when contention starts.
 * Why honest clients keep passing: while contended, all clients together
 * refill at most headroom (80%) of perMin, less than G's refill, so G climbs
 * back to half instead of emptying; the half kept in reserve (10 s of
 * capacity) absorbs the clients' stored 10 s of share (at most 8 s of
 * capacity, plus 1 call per client). A client using less than its share
 * always has a token, so it is only refused if G itself is empty, which
 * takes more than about perMin/30 subnets (fresh ones starting full, or ones
 * returning after a minute's pause) bursting together. Past that, every
 * client still gets ~1/active of the lane: degraded, not starved by one.
 * take(key, n) → true if admitted. Memory: the clients of the last minute (≤ maxKeys).
 */
export function makeFairLimiter({ perMin, burst = Math.max(30, perMin / 3), headroom = 0.8, maxKeys = 50_000, now = () => Date.now() }) {
  const rate = perMin / 60_000; // tokens per ms
  const g = { tokens: burst, at: now() };
  const keys = new Map(); // key → { tokens, at, seen }; Map order = last seen
  return {
    take(key, n = 1) {
      const t = now();
      g.tokens = Math.min(burst, g.tokens + (t - g.at) * rate);
      g.at = t;
      let e = keys.get(key);
      if (e) keys.delete(key); // re-inserted below: Map order = recency
      for (const [k, x] of keys) { // the stalest first: forget clients idle for a minute (or over maxKeys)
        if (x.seen > t - 60_000 && keys.size < maxKeys) break;
        keys.delete(k);
      }
      const share = (headroom * rate) / (keys.size + 1);
      const cap = Math.max(1, share * 10_000);
      if (!e) e = { tokens: cap, at: t };
      e.tokens = Math.min(cap, e.tokens + (t - e.at) * share);
      e.at = t;
      e.seen = t;
      keys.set(key, e);
      if (g.tokens < n) return false;
      if (g.tokens < burst / 2 && e.tokens < n) return false; // contended: only within the fair share
      g.tokens -= n;
      e.tokens = Math.max(0, e.tokens - n);
      return true;
    },
    stats() { return { active: keys.size, tokens: Math.floor(g.tokens), burst }; },
  };
}

/** Client IP: the proxy header only when the TCP peer is the local Caddy. */
export function clientIp(req) {
  const peer = req.socket?.remoteAddress ?? "";
  const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  const xff = req.headers?.["x-forwarded-for"];
  if (local && typeof xff === "string" && xff) return xff.split(",").at(-1).trim();
  return peer;
}

/** An upstream URL for the log: its origin only (a paid RPC URL carries its key in the path or query). */
export function safeOrigin(url) {
  try { return new URL(url).origin; } catch { return "<upstream>"; }
}

/**
 * Some providers quote the request URL in an error body: blank it, and the key
 * on its own, before the reply leaves. Literal matches only, so results that
 * merely contain links are relayed byte for byte.
 */
export function hideUpstream(text, upstream) {
  let u;
  try { u = new URL(upstream); } catch { return text; }
  const keys = [...u.pathname.split("/"), ...u.searchParams.values(), u.password].filter((x) => x.length >= 8);
  const whole = u.pathname.length > 1 || u.search ? [upstream, u.pathname + u.search] : [];
  let out = text;
  for (const x of [...whole, ...keys]) out = out.split(x).join("<redacted>").split(x.replaceAll("/", "\\/")).join("<redacted>");
  return out;
}

/**
 * The last resort when a request's handler threw (hostile JSON, a client that
 * hung up): end that request. Uncaught, the rejection would stop the process.
 */
export function failRequest(res, e, who) {
  console.error(`${who}: request failed: ${e?.code ?? e?.name}`);
  if (res.headersSent) return res.destroy();
  res.writeHead(400, { "content-type": "application/json" });
  res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"bad request"}}');
}

function serve() {
  const port = Number(process.env.GUARD_PORT ?? 8545);
  const upstream = process.env.UPSTREAM; // no default: never proxy a chain by guess
  if (!upstream) { console.error("rpc-guard: UPSTREAM is required"); process.exit(1); }
  const MAX = 1 << 20;
  // Rate limits (off unless set; production sets them in ops/prod/env.sh).
  // Calls in a batch count individually. Per-IP limits are generous because
  // Iranian mobile carriers put many users behind one CGNAT address; the
  // global limit is what protects the paid RPC plan. rc4: the global budget
  // is FAIR-SHARED by client subnet (makeFairLimiter): a single bucket let
  // RPC_RATE_PER_MIN_GLOBAL / RPC_RATE_PER_MIN_IP IPs (17 at the defaults)
  // drain it and refuse every user.
  const perIp = Number(process.env.RPC_RATE_PER_MIN_IP ?? 0);
  const global = Number(process.env.RPC_RATE_PER_MIN_GLOBAL ?? 0);
  const maxBatch = Number(process.env.RPC_MAX_BATCH ?? 100);
  const ipLim = perIp > 0 ? makeLimiter({ perMin: perIp, burst: Math.max(50, perIp / 4) }) : null;
  const allLim = global > 0 ? makeFairLimiter({ perMin: global }) : null;
  http
    .createServer((req, res) => {
      const reply = (code, obj) => {
        const text = JSON.stringify(obj); // may throw: before the status goes out
        res.writeHead(code, { "content-type": "application/json" });
        res.end(text);
      };
      if (req.method !== "POST") return reply(405, refusal(null, req.method));
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > MAX) req.destroy();
      });
      const answer = async () => {
        let body;
        try { body = JSON.parse(raw); } catch { return reply(400, refusal(null, "(bad json)")); }
        const verdict = guardBody(body);
        if (!verdict.forward) return reply(200, verdict.response);
        const calls = Array.isArray(body) ? body.length : 1;
        if (calls > maxBatch) return reply(413, refusal(null, "(batch too large)"));
        const ip = clientIp(req);
        if ((ipLim && !ipLim.take(ip, calls)) || (allLim && !allLim.take(subnetOf(ip), calls))) {
          res.setHeader("retry-after", "5");
          return reply(429, { jsonrpc: "2.0", id: Array.isArray(body) ? null : body?.id ?? null, error: { code: -32005, message: "rate limited" } });
        }
        try {
          const r = await fetch(upstream, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: raw,
          });
          const text = hideUpstream(await r.text(), upstream); // may throw: before the status goes out
          res.writeHead(r.status, { "content-type": "application/json" });
          res.end(text);
        } catch (e) {
          reply(502, { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32603, message: "upstream down" } });
        }
      };
      req.on("end", () => answer().catch((e) => failRequest(res, e, "rpc-guard")));
    })
    .listen(port, "127.0.0.1", () => console.log(`rpc-guard :${port} → ${safeOrigin(upstream)}` +
      `${global > 0 ? ` (${global}/min fair-shared by /24 and /48` : " (no global limit"}, ${perIp > 0 ? `${perIp}/min/IP)` : "no per-IP limit)"}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve();
