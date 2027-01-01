// Run: nice node --test --test-concurrency=1 ops/maintainer/*.test.mjs
// Local only: names come from a fake table, pages from a server on 127.0.0.1.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { checkUrl, createFetcher, isPublicAddress, USER_AGENT } from "./safe-fetch.mjs";

const PUBLIC = "93.184.215.14";
let server, seen, dns, pinned;
const routes = {
  "/ok": (q, s) => s.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "id=1" }).end("<p>سلام</p>"),
  "/old": (q, s) => s.writeHead(200, { "content-type": "text/html; charset=windows-1256" }).end(Buffer.from([0xe4, 0xd1, 0xce])),
  "/big": (q, s) => s.writeHead(200, { "content-type": "text/html" }).end("x".repeat(50_000)),
  "/bomb": (q, s) => s.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }).end(gzipSync("y".repeat(5_000_000))),
  "/odd": (q, s) => s.writeHead(200, { "content-type": "text/html", "content-encoding": "constructor" }).end("x"),
  "/zip": (q, s) => s.writeHead(200, { "content-type": "application/zip" }).end("PK"),
  "/slow": (q, s) => s.writeHead(200, { "content-type": "text/html" }).write("a"),
  "/cut": (q, s) => { s.writeHead(200, { "content-type": "text/html", "content-length": "100" }); s.write("a"); setTimeout(() => s.destroy(), 20); },
  "/loop": (q, s) => s.writeHead(302, { location: "/loop" }).end(),
  "/go": (q, s) => s.writeHead(302, { location: new URL(q.url, "https://x.test").searchParams.get("to") }).end(),
};
before(async () => {
  server = http.createServer((q, s) => { seen.push({ host: q.headers.host, url: q.url, headers: q.headers }); (routes[q.url.split("?")[0]] ?? ((_, r) => r.writeHead(404).end()))(q, s); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
});
after(() => { server.closeAllConnections(); server.close(); });

const fetcher = (limits = {}) => {
  seen = []; pinned = [];
  dns = { "shop.test": [PUBLIC], "inside.test": ["10.0.0.5"], "mixed.test": [PUBLIC, "127.0.0.1"], "meta.test": ["169.254.169.254"] };
  return createFetcher({
    limits: { gapMs: 0, ms: 2_000, ...limits },
    resolve: async (h) => { if (!dns[h]) throw Object.assign(new Error(), { code: "ENOTFOUND" }); return dns[h].map((address) => ({ address })); },
    // Takes the place of TLS only: what would have been connected to is recorded.
    request: (o, cb) => {
      o.lookup(o.host, {}, (_e, ip) => pinned.push(ip));
      assert.equal(o.port, 443); assert.equal(o.servername, o.host); assert.equal(o.agent, false);
      assert.equal("rejectUnauthorized" in o, false);
      return http.request({ host: "127.0.0.1", port: server.address().port, path: o.path, headers: { ...o.headers, host: o.host }, signal: o.signal, agent: false }, cb);
    },
  });
};
const code = (c) => (e) => e.code === c;
const go = (to) => `https://shop.test/go?to=${encodeURIComponent(to)}`;

test("only addresses in public use are allowed", () => {
  for (const ip of ["93.184.215.14", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of ["0.0.0.0", "10.1.2.3", "100.64.0.1", "100.100.100.200", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "168.63.129.16", "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1",
    "fc00::1", "fd00:ec2::254", "fe80::1", "fe80::1%eth0", "ff02::1", "2002:7f00:1::", "2001:0:1::", "2001:db8::1", "", "x", undefined]) assert.equal(isPublicAddress(ip), false, String(ip));
});

test("only https, a real name, the usual port, no password", () => {
  assert.equal(checkUrl("https://shop.test./a#b").href, "https://shop.test/a");
  for (const u of ["http://shop.test", "ftp://shop.test", "file:///etc/passwd", "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/",
    "https://localhost/", "https://shop.test:8443/", "https://me:pw@shop.test/", "nonsense"]) assert.throws(() => checkUrl(u), code("bad-url"), u);
});

test("reads a page at the address it checked, as nobody in particular", async () => {
  const get = fetcher();
  const r = await get("https://shop.test/ok");
  assert.deepEqual([r.status, r.body, r.truncated, r.url], [200, "<p>سلام</p>", false, "https://shop.test/ok"]);
  await get("https://shop.test/ok");
  assert.deepEqual(pinned, [PUBLIC, PUBLIC]);
  for (const s of seen) {
    assert.equal(s.headers["user-agent"], USER_AGENT);
    for (const h of ["cookie", "referer", "authorization", "from"]) assert.equal(s.headers[h], undefined, h);
  }
  assert.doesNotMatch(USER_AGENT, /dovizir|@/i);
  assert.equal((await get("https://shop.test/old")).body, "نرخ");
  assert.equal((await get("https://shop.test/none")).status, 404);
});

test("a name that points inside is refused, also when only one of its addresses does", async () => {
  const get = fetcher();
  for (const h of ["inside", "mixed", "meta"]) await assert.rejects(get(`https://${h}.test/ok`), code("private-address"));
  await assert.rejects(get("https://gone.test/ok"), code("no-such-host"));
  assert.equal(seen.length, 0);
});

test("every redirect is checked again", async () => {
  const get = fetcher();
  assert.equal((await get(go("/ok"))).url, "https://shop.test/ok");
  for (const h of ["inside", "mixed", "meta"]) await assert.rejects(get(go(`https://${h}.test/ok`)), code("private-address"));
  for (const u of ["http://shop.test/ok", "https://127.0.0.1/", "https://[::1]/", "file:///etc/passwd", "https://shop.test:22/"]) await assert.rejects(get(go(u)), code("bad-url"), u);
  assert.ok(seen.every((s) => s.url.startsWith("/go") || s.url === "/ok"));
  assert.equal(seen.filter((s) => s.url === "/ok").length, 1);
});

test("a name that changes its address between two hops is caught", async () => {
  const get = fetcher();
  routes["/turn"] = (q, s) => { dns["shop.test"] = ["127.0.0.1"]; s.writeHead(302, { location: "/ok" }).end(); };
  await assert.rejects(get("https://shop.test/turn"), code("private-address"));
});

test("redirects are limited in number and to the sites asked for", async () => {
  const get = fetcher();
  await assert.rejects(get("https://shop.test/loop"), code("redirects"));
  assert.equal(seen.length, 5);
  dns["other.test"] = [PUBLIC];
  await assert.rejects(get(go("https://other.test/ok"), { hosts: ["shop.test"] }), code("other-host"));
});

test("size counts after unpacking, and the rest is cut", async () => {
  const get = fetcher({ bytes: 10_000 });
  for (const p of ["/big", "/bomb"]) {
    const r = await get(`https://shop.test${p}`);
    assert.equal(r.body.length, 10_000); assert.equal(r.truncated, true);
  }
});

test("slow, cut off, or not text", async () => {
  const get = fetcher({ ms: 300 });
  await assert.rejects(get("https://shop.test/slow"), code("timeout"));
  await assert.rejects(get("https://shop.test/cut"), code("network"));
  await assert.rejects(get("https://shop.test/zip"), code("type"));
  await assert.rejects(get("https://shop.test/odd"), code("type"));
  const hang = createFetcher({ limits: { ms: 50 }, resolve: () => new Promise((r) => setTimeout(r, 500, [])) });
  await assert.rejects(hang("https://shop.test/"), code("timeout"));
});

test("waits between two requests to one site, not between two sites", async () => {
  const waits = [];
  const resolve = async () => { throw new Error("stop"); };
  const get = createFetcher({ limits: { gapMs: 2_000 }, resolve, sleep: async (ms) => waits.push(ms) });
  for (const h of ["a.test", "b.test", "a.test"]) await assert.rejects(get(`https://${h}/`), code("dns"));
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 1_500 && waits[0] <= 2_000);
});
