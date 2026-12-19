// Run: node --test ops/qa/rpc-guard.test.mjs
// The qa anvil is reachable from the internet through Caddy's /_rpc. Anvil
// exposes cheat methods (reset, time travel, set balance) AND its accounts are
// UNLOCKED — the deployer is the maintainer, #1 is the demo sarraf. The guard
// must make the public RPC behave like a real chain's: reads + signed raw txs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedMethod, guardBody, makeLimiter, clientIp } from "./rpc-guard.mjs";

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
