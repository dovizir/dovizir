// Run: node --test ops/qa/rpc-guard.test.mjs
// The qa anvil is reachable from the internet through Caddy's /_rpc. Anvil
// exposes cheat methods (reset, time travel, set balance) AND its accounts are
// UNLOCKED — the deployer is the maintainer, #1 is the demo sarraf. The guard
// must make the public RPC behave like a real chain's: reads + signed raw txs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { isAllowedMethod, guardBody, makeLimiter, makeFairLimiter, subnetOf, safeOrigin, clientIp, hideUpstream } from "./rpc-guard.mjs";

test("ordinary dapp reads and signed transactions pass", () => {
  for (const m of [
    "eth_chainId", "eth_blockNumber", "eth_call", "eth_getBalance", "eth_getLogs",
    "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory",
    "eth_getTransactionReceipt", "eth_getTransactionCount", "eth_getCode",
    "eth_getBlockByNumber", "eth_sendRawTransaction", "net_version",
  ]) assert.equal(isAllowedMethod(m), true, m);
});

test("anvil/evm/hardhat cheat methods are refused (nobody resets the demo mid-pitch)", () => {
  for (const m of ["anvil_reset", "anvil_setBalance", "anvil_impersonateAccount",
    "evm_increaseTime", "evm_mine", "evm_revert", "evm_snapshot", "hardhat_setCode",
    "anvil_dumpState", "anvil_loadState"]) assert.equal(isAllowedMethod(m), false, m);
});

test("node-side signing with the UNLOCKED anvil accounts is refused", () => {
  for (const m of ["eth_sendTransaction", "eth_sign", "eth_signTransaction",
    "eth_signTypedData_v4", "personal_sign", "personal_unlockAccount"])
    assert.equal(isAllowedMethod(m), false, m);
});

test("unknown methods are refused by default (allowlist, not denylist)", () => {
  assert.equal(isAllowedMethod("eth_somethingNew"), false);
  assert.equal(isAllowedMethod("debug_traceTransaction"), false);
  assert.equal(isAllowedMethod(undefined), false);
});

test("single request: allowed → forward; refused → JSON-RPC error with the same id", () => {
  assert.deepEqual(guardBody({ jsonrpc: "2.0", id: 7, method: "eth_chainId" }), { forward: true });
  const r = guardBody({ jsonrpc: "2.0", id: 7, method: "anvil_reset" });
  assert.equal(r.forward, false);
  assert.equal(r.response.id, 7);
  assert.equal(r.response.error.code, -32601);
});

test("a batch with ANY refused call is refused whole — no smuggling inside a batch", () => {
  const ok = guardBody([{ id: 1, method: "eth_chainId" }, { id: 2, method: "eth_blockNumber" }]);
  assert.deepEqual(ok, { forward: true });
  const bad = guardBody([{ id: 1, method: "eth_chainId" }, { id: 2, method: "anvil_setBalance" }]);
  assert.equal(bad.forward, false);
  assert.ok(Array.isArray(bad.response));
  assert.equal(bad.response.length, 2);
  assert.ok(bad.response.every((x) => x.error));
});

test("garbage is refused, not forwarded", () => {
  assert.equal(guardBody(null).forward, false);
  assert.equal(guardBody("eth_chainId").forward, false);
  assert.equal(guardBody([]).forward, false);
});

test("rate limiter: burst, then refill over time; keys independent", () => {
  let t = 0;
  const lim = makeLimiter({ perMin: 60, burst: 3, now: () => t });
  assert.equal(lim.take("a", 3), true);
  assert.equal(lim.take("a"), false); // burst spent
  assert.equal(lim.take("b"), true); // another IP is unaffected
  t += 1000; // 60/min = 1/s
  assert.equal(lim.take("a"), true);
  assert.equal(lim.take("a"), false);
  t += 60_000;
  assert.equal(lim.take("a", 3), true); // refills only up to the burst
  assert.equal(lim.take("a"), false);
});

test("rate limiter stays bounded and a dropped bucket restarts full", () => {
  const lim = makeLimiter({ perMin: 1, burst: 1, maxKeys: 2, now: () => 0 });
  lim.take("x"); lim.take("y"); lim.take("z"); // x evicted
  assert.equal(lim.take("x"), true);
});

test("client IP: X-Forwarded-For trusted only from the local proxy", () => {
  const req = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff ? { "x-forwarded-for": xff } : {} });
  assert.equal(clientIp(req("127.0.0.1", "1.2.3.4")), "1.2.3.4");
  assert.equal(clientIp(req("127.0.0.1", "9.9.9.9, 1.2.3.4")), "1.2.3.4"); // last hop = what Caddy saw
  assert.equal(clientIp(req("5.6.7.8", "1.2.3.4")), "5.6.7.8"); // spoofed header ignored
});

// --- rc4: fair sharing ------------------------------------------------------
test("subnetOf: /24 for IPv4 (and IPv4-mapped), /48 for IPv6", () => {
  assert.equal(subnetOf("203.0.113.7"), "203.0.113.0/24");
  assert.equal(subnetOf("203.0.113.250"), subnetOf("203.0.113.1"));
  assert.notEqual(subnetOf("203.0.114.1"), subnetOf("203.0.113.1"));
  assert.equal(subnetOf("::ffff:203.0.113.9"), "203.0.113.0/24");
  assert.equal(subnetOf("2001:db8:abcd:12::1"), "2001:db8:abcd::/48");
  assert.equal(subnetOf("2001:DB8:ABCD:ffff:1:2:3:4"), "2001:db8:abcd::/48"); // a whole /64 (and /48) is one client
  assert.equal(subnetOf("2001:db8::1"), "2001:db8:0::/48");
  assert.equal(subnetOf(""), "?");
});

test("safeOrigin: the log never carries a paid RPC URL's path or query", () => {
  assert.equal(safeOrigin("https://celo-mainnet.example.io/v3/SECRETKEY?x=1"), "https://celo-mainnet.example.io");
  assert.equal(safeOrigin("not a url"), "<upstream>");
});

/**
 * Simulated clients against one lane, 10 ms ticks. flood: [{ key, perSec }] heavy
 * clients; honest: [{ key, every }] light clients (one call every `every` ms).
 */
function simulate(lim, { ms, flood, honest, clock }) {
  const r = { honestRefused: 0, honestSent: 0, admitted: 0, floodRefused: 0 };
  for (let t = 0; t < ms; t += 10) {
    clock.t = t;
    for (const f of flood) for (let i = 0; i < f.perSec / 100; i++) { if (lim.take(f.key)) r.admitted++; else r.floodRefused++; }
    for (const h of honest) if (t % h.every === 0) { r.honestSent++; if (lim.take(h.key)) r.admitted++; else r.honestRefused++; }
  }
  return r;
}

test("fair limiter: one client alone may use the whole lane (work-conserving)", () => {
  const clock = { t: 0 };
  const lim = makeFairLimiter({ perMin: 600, now: () => clock.t });
  const r = simulate(lim, { ms: 120_000, flood: [{ key: "a", perSec: 100 }], honest: [], clock });
  assert.ok(r.admitted >= 1100 && r.admitted <= 1200 + lim.stats().burst, `admitted ${r.admitted} of 1200 in 2 min`);
});

test("fair limiter: the rc3 failure (a few heavy clients drain the one bucket) no longer refuses a light client", () => {
  const clock = { t: 0 };
  const flood = [1, 2, 3, 4, 5].map((i) => ({ key: `10.0.${i}.0/24`, perSec: 100 }));
  const honest = [{ key: "198.51.100.0/24", every: 2000 }];
  // rc3: one makeLimiter bucket for everyone.
  const one = makeLimiter({ perMin: 600, burst: 100, maxKeys: 1, now: () => clock.t });
  const old = simulate({ take: () => one.take("*") }, { ms: 300_000, flood, honest, clock });
  assert.ok(old.honestRefused > old.honestSent * 0.8, `rc3 single bucket: ${old.honestRefused}/${old.honestSent} honest refused`);
  clock.t = 0;
  const lim = makeFairLimiter({ perMin: 600, now: () => clock.t });
  const r = simulate(lim, { ms: 300_000, flood, honest, clock });
  assert.equal(r.honestRefused, 0, `${r.honestRefused}/${r.honestSent} honest calls refused`);
  assert.ok(r.floodRefused > 100_000, "the flood was throttled");
  assert.ok(r.admitted <= 600 * 5 + lim.stats().burst, `lane total ${r.admitted} stays within its budget`);
});

test("fair limiter: many spread subnets, and a whole /24 of IPs, cannot refuse light clients", () => {
  // The guarantee holds for a client using less than its fair share, 0.8 x perMin / active
  // subnets: a 1 Hz receipt poller on a 3600/min lane up to ~45 flooding subnets.
  for (const nFlood of [1, 8, 20, 40]) {
    const clock = { t: 0 };
    const lim = makeFairLimiter({ perMin: 3600, now: () => clock.t });
    const flood = Array.from({ length: nFlood }, (_, i) => ({ key: subnetOf(`10.${i}.7.1`), perSec: Math.ceil(1000 / nFlood) + 100 }));
    // a member polling a receipt once a second, and two that pay now and then
    const honest = [{ key: subnetOf("198.51.100.7"), every: 1000 }, { key: subnetOf("192.0.2.9"), every: 7000 }, { key: subnetOf("100.64.3.3"), every: 15_000 }];
    const r = simulate(lim, { ms: 300_000, flood, honest, clock });
    assert.equal(r.honestRefused, 0, `${nFlood} flooding subnets: ${r.honestRefused}/${r.honestSent} honest refused`);
    assert.ok(r.admitted <= 3600 * 5 + lim.stats().burst, `${nFlood} flooding subnets: lane total ${r.admitted} within budget`);
  }
  // 256 IPs of ONE /24 are one client.
  const clock = { t: 0 };
  const lim = makeFairLimiter({ perMin: 1200, now: () => clock.t });
  const keys = Array.from({ length: 256 }, (_, i) => subnetOf(`203.0.113.${i}`));
  assert.equal(new Set(keys).size, 1);
  const r = simulate(lim, { ms: 120_000, flood: [{ key: keys[0], perSec: 5000 }], honest: [{ key: subnetOf("198.51.100.7"), every: 500 }], clock });
  assert.equal(r.honestRefused, 0);
});

test("fair limiter: memory holds only the clients of the last minute, at most maxKeys", () => {
  const clock = { t: 0 };
  const lim = makeFairLimiter({ perMin: 600, maxKeys: 100, now: () => clock.t });
  for (let i = 0; i < 1000; i++) lim.take(`k${i}`);
  assert.ok(lim.stats().active <= 100);
  clock.t = 61_000;
  lim.take("late");
  assert.equal(lim.stats().active, 1);
});

test("a provider that echoes the request URL cannot leak the key through /_rpc", () => {
  const up = "https://rpc.example.com/v2/s3cretApiKey123";
  const echoed = JSON.stringify({ error: { message: `limit for ${up}, key s3cretApiKey123, path /v2/s3cretApiKey123` } });
  assert.ok(!hideUpstream(echoed, up).includes("s3cretApiKey123"));
  assert.ok(!hideUpstream(echoed.replaceAll("/", "\\/"), up).includes("s3cretApiKey123"));
  assert.ok(!hideUpstream("bad token abcdefgh12345678", "https://x.io/?apikey=abcdefgh12345678").includes("abcdefgh"));
  // A result that merely contains a link is relayed byte for byte.
  const ok = '{"result":"https://example.org/logo.png"}';
  assert.equal(hideUpstream(ok, up), ok);
  assert.equal(hideUpstream(ok, "https://forno.celo.org"), ok);
});

test("one bad request or a broken upstream reply never stops the running guard", async () => {
  // A stub chain that cuts its reply to eth_getLogs short.
  const stub = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (!raw.includes("eth_getLogs")) return res.end('{"jsonrpc":"2.0","id":1,"result":"0xa4ec"}');
    res.writeHead(200, { "content-length": "100" });
    res.write("{", () => res.destroy());
  }).listen(0, "127.0.0.1");
  const spare = net.createServer().listen(0, "127.0.0.1");
  await Promise.all([once(stub, "listening"), once(spare, "listening")]);
  const port = spare.address().port;
  await new Promise((r) => spare.close(r));
  const guard = spawn(process.execPath, [fileURLToPath(new URL("./rpc-guard.mjs", import.meta.url))],
    { env: { PATH: process.env.PATH, GUARD_PORT: String(port), UPSTREAM: `http://127.0.0.1:${stub.address().port}` } });
  const post = (body) => fetch(`http://127.0.0.1:${port}/`, { method: "POST", body })
    .then(async (r) => [r.status, (await r.json()).error?.code], (e) => [e.message]);
  const deep = "[".repeat(100_000) + "]".repeat(100_000);
  try {
    await new Promise((resolve, reject) => { guard.stdout.once("data", resolve); guard.once("exit", reject); });
    assert.deepEqual(await post('{"id":1,"method":{"toString":null}}'), [400, -32600], "method that is not a string");
    assert.deepEqual(await post(`{"id":${deep},"method":"x"}`), [400, -32600], "deeply nested id");
    assert.deepEqual(await post('{"id":1,"method":"eth_getLogs"}'), [502, -32603], "upstream reply cut short");
    assert.deepEqual(await post('{"id":1,"method":"eth_chainId"}'), [200, undefined], "the next client is served");
  } finally {
    guard.kill();
    stub.close();
  }
});
