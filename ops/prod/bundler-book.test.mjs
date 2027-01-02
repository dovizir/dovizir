// Run: node --test ops/prod/bundler-book.test.mjs
// bundler-guard's rc3 memory: per-sender penalty (attributed only to the
// sender's own validation), the in-flight cap, the executor breaker, and the
// persisted state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  DAY, EP_ABI, MIN, attributeRevert, emptyBook, healthReverts, loadBook, makeBook, makeTracker, parseLadder, penaltyKey, revertData, saveBook,
  simulateCalldata,
} from "./bundler-book.mjs";
import { clientIp, guardCall, sendResults } from "./bundler-guard.mjs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { decodeFunctionData, encodeErrorResult } = require("viem");

const PM = "0xa4e00cb342b36ec9fdc4b50b3d527c3643d4c49e";
const END = "00006b49d200";
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const op = (sender, o = {}) => ({
  sender, nonce: "0x1", initCode: "0x", callData: "0xb61d27f6", callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1",
  maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: "0x", signature: "0x", ...o,
});
const h = (i) => `0x${i.toString(16).padStart(64, "0")}`;
const failedOp = (reason) => encodeErrorResult({ abi: EP_ABI, errorName: "FailedOp", args: [0n, reason] });
const validation = (sigFailed) => encodeErrorResult({ abi: EP_ABI, errorName: "ValidationResult", args: [
  { preOpGas: 1n, prefund: 1n, sigFailed, validAfter: 0, validUntil: 0, paymasterContext: "0x" },
  { stake: 0n, unstakeDelaySec: 0n }, { stake: 0n, unstakeDelaySec: 0n }, { stake: 0n, unstakeDelaySec: 0n }] });
function clock(t = 1_000 * DAY) { const c = { t, now: () => c.t }; return c; }

test("attribution: only the sender's own validation is blamed", () => {
  for (const r of ["AA25 invalid account nonce", "AA23 reverted (or OOG)", "AA21 didn't pay prefund", "AA24 signature error"]) {
    assert.equal(attributeRevert(failedOp(r)).blame, true, r);
  }
  // a third party can cause these, or they are the paymaster's verdict: never blamed
  for (const r of ["AA10 sender already constructed", "AA13 initCode failed or OOG", "AA33 reverted (or OOG)", "AA32 paymaster expired or not due",
    "AA31 paymaster deposit too low", "AA40 over verificationGasLimit", "AA95 out of gas"]) {
    assert.equal(attributeRevert(failedOp(r)).blame, false, r);
  }
  // a top-up's token check is the sender's own: its USDT, its authorization
  const fuel = op(A, { paymasterAndData: PM + "00".repeat(320) });
  for (const r of ["AA33 reverted (or OOG)", "AA33 reverted: MockUsdt: insufficient balance"]) assert.equal(attributeRevert(failedOp(r), fuel).blame, true, r);
  for (const r of ["AA33 reverted: Paymaster: maintainer fund empty", "AA33 reverted: Paymaster: top-up off", "AA31 paymaster deposit too low"]) {
    assert.equal(attributeRevert(failedOp(r), fuel).blame, false, r);
  }
  assert.equal(attributeRevert(failedOp("AA33 reverted (or OOG)"), op(A, { paymasterAndData: PM + END })).blame, false);
  assert.deepEqual(attributeRevert(validation(true)), { blame: true, why: "AA24 signature error" });
  assert.equal(attributeRevert(validation(false)).blame, false); // validates again: an Alto fault or an undone flip
  assert.equal(attributeRevert(null).blame, false);
  assert.equal(attributeRevert("0xdeadbeef").blame, false);
  assert.equal(revertData({ data: "0xab" }), "0xab");
  assert.equal(revertData({ data: { data: "0xcd" } }), "0xcd");
  assert.equal(revertData({ message: "x" }), null);
  // the calldata round-trips the op as Alto's JSON gives it
  const d = decodeFunctionData({ abi: EP_ABI, data: simulateCalldata(op(A, { nonce: "0x2a", paymasterAndData: PM + END })) });
  assert.equal(d.args[0].nonce, 42n);
  assert.equal(d.args[0].paymasterAndData.toLowerCase(), PM + END);
});

test("penalty escalates 10 min → 1 h → 24 h, merges a burst, and is forgotten after 7 days", () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now });
  assert.equal(b.admit(op(A)), null);
  assert.equal(b.strike(A, "x"), 10 * MIN);
  assert.match(b.admit(op(A)), /paused on this bundler for 10 more minute/);
  assert.equal(b.admit(op(B)), null); // nobody else is affected
  c.t += 20_000;
  b.strike(A, "same incident"); // within a minute: one strike
  assert.equal(b.state.senders[A].strikes.length, 1);
  c.t += 11 * MIN;
  assert.equal(b.admit(op(A)), null);
  assert.equal(b.strike(A, "x"), 60 * MIN);
  c.t += 61 * MIN;
  assert.equal(b.strike(A, "x"), 1440 * MIN);
  c.t += 1441 * MIN;
  assert.equal(b.strike(A, "x"), 1440 * MIN); // capped at the last rung
  c.t += 8 * DAY;
  b.prune();
  assert.equal(b.state.senders[A], undefined);
  assert.equal(b.strike(A, "x"), 10 * MIN); // a clean week: back to the first rung
  assert.deepEqual(parseLadder("5, 30"), [5, 30]);
  assert.deepEqual(parseLadder("x,1"), [10, 60, 1440]);
});

test("in-flight cap per sender, with reservations for interleaved requests", () => {
  const b = makeBook({ paymaster: PM, now: clock().now, cfg: { maxInflight: 2 } });
  b.track(h(1), op(A));
  assert.equal(b.reserve([op(A)]), null);
  assert.match(b.admit(op(A)), /too many pending operations/);
  assert.match(b.reserve([op(A)]), /too many pending/);
  assert.equal(b.admit(op(B)), null);
  b.release([op(A)]);
  assert.equal(b.admit(op(A)), null);
  assert.match(b.reserve([op(B), op(B), op(B)]), /too many/); // a batch counts every op
});

test("breaker: 5 reverts in 30 min admit only sponsored ops and known senders, then closes", () => {
  const c = clock();
  const logs = [];
  const b = makeBook({ paymaster: PM, now: c.now, cfg: { log: (m) => logs.push(m) } });
  b.included(B); // B had an op included recently
  for (let i = 0; i < 4; i++) { b.noteRevert(h(i)); c.t += MIN; }
  b.noteRevert(h(3)); // the same tx again (guard + health): counted once
  assert.equal(b.breakerOpen(), false);
  b.noteRevert(h(9));
  assert.equal(b.breakerOpen(), true);
  assert.ok(logs.some((m) => m.startsWith("BREAKER OPEN")));
  assert.match(b.admit(op(C)), /protective mode/); // a first-time self-paid stranger waits
  assert.equal(b.admit(op(C, { paymasterAndData: PM + END })), null); // a sponsored op (a member) still goes
  assert.equal(b.admit(op(B)), null); // a known sender still goes
  c.t += 31 * MIN;
  assert.equal(b.breakerOpen(), false);
  assert.equal(b.admit(op(C)), null);
});

test("tracker: the culprit of a reverted bundle is penalised, the resubmitted bystander is not", async () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now });
  const attacker = op(A, { nonce: "0x5" });
  const bystander = op(B, { paymasterAndData: PM + END });
  b.track(h(1), attacker);
  b.track(h(2), bystander);
  const st = { [h(1)]: { status: "submitted", transactionHash: h(77) }, [h(2)]: { status: "submitted", transactionHash: h(77) } };
  const reads = { sim: 0, rc: 0 };
  const pass = makeTracker(b, {
    now: c.now,
    statuses: async (hs) => hs.map((x) => st[x] ?? null),
    simulate: async (o) => { reads.sim++; return o.sender === A ? failedOp("AA25 invalid account nonce") : validation(false); },
    receipt: async () => { reads.rc++; return { status: "0x0" }; },
  });
  await pass();
  assert.equal(reads.sim, 0); // nothing failed yet: no paid read
  // The bundle reverted; Alto re-filtered: the attacker's op is dropped as failed, the bystander resubmitted.
  st[h(1)] = { status: "failed", transactionHash: h(77) };
  st[h(2)] = { status: "queued", transactionHash: null };
  await pass();
  assert.ok(b.penaltyLeft(A) > 0);
  assert.equal(b.penaltyLeft(B), 0);
  assert.equal(b.state.reverts.length, 1); // receipt confirmed the revert, once
  st[h(2)] = { status: "included", transactionHash: h(78) };
  await pass();
  assert.equal(b.isGood(B), true);
  assert.deepEqual(Object.keys(b.state.tracked), []);
  assert.deepEqual(reads, { sim: 1, rc: 1 });
});

test("tracker: unattributable failures are never penalised", async () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now });
  const verdicts = [
    validation(false), // validates again (Alto fault, executor out of gas, shutdown, undone flip)
    failedOp("AA10 sender already constructed"), // someone deployed the counterfactual account first
    failedOp("AA33 reverted (or OOG)"), // the paymaster's verdict (member removed)
    failedOp("AA32 paymaster expired or not due"), // the sarraf's daily budget
    null, // the check itself failed
  ];
  verdicts.forEach((_, i) => b.track(h(i + 1), op(`0x${String(i + 4).repeat(40)}`)));
  const pass = makeTracker(b, {
    now: c.now,
    statuses: async (hs) => hs.map(() => ({ status: "rejected", transactionHash: null })),
    simulate: async (o) => { const v = verdicts[Number(o.sender[2]) - 4]; if (v === null) throw new Error("rpc down"); return v; },
    receipt: async () => null,
  });
  await pass();
  assert.deepEqual(b.state.senders, {});
  assert.deepEqual(b.state.tracked, {});
});

test("tracker: attribution reads are rate limited, ops that never settle are forgotten without penalty", async () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now, cfg: { attributionPerMin: 2 } });
  for (let i = 1; i <= 5; i++) b.track(h(i), op(`0x${String(i).repeat(40)}`));
  let sims = 0;
  const pass = makeTracker(b, { now: c.now, statuses: async (hs) => hs.map(() => ({ status: "rejected" })),
    simulate: async () => { sims++; return failedOp("AA25 invalid account nonce"); }, receipt: async () => null });
  await pass();
  assert.equal(sims, 2);
  assert.equal(Object.keys(b.state.senders).length, 2);
  // not_found for longer than 2 min (Alto restarted) → dropped, nobody penalised
  const b2 = makeBook({ paymaster: PM, now: c.now });
  b2.track(h(9), op(C));
  const p2 = makeTracker(b2, { now: c.now, statuses: async (hs) => hs.map(() => null), simulate: async () => assert.fail(), receipt: async () => null });
  await p2();
  assert.equal(Object.keys(b2.state.tracked).length, 1);
  c.t += 3 * MIN;
  await p2();
  assert.equal(Object.keys(b2.state.tracked).length, 0);
  // Alto unreachable (undefined): kept
  b2.track(h(10), op(C));
  const p3 = makeTracker(b2, { now: c.now, statuses: async (hs) => hs.map(() => undefined), simulate: async () => assert.fail(), receipt: async () => null });
  c.t += 10 * MIN;
  await p3();
  assert.equal(Object.keys(b2.state.tracked).length, 1);
  c.t += 21 * MIN; // ... but not forever
  await p3();
  assert.equal(Object.keys(b2.state.tracked).length, 0);
});

test("state persists across a restart, 0600, and a torn file starts empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const path = join(dir, "bundler-guard.json");
  const c = clock();
  const b = makeBook({ state: loadBook(path), paymaster: PM, now: c.now });
  b.strike(A, "x");
  b.track(h(1), op(B));
  b.noteRevert(h(5));
  saveBook(path, b.state);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const again = makeBook({ state: loadBook(path), paymaster: PM, now: c.now });
  assert.ok(again.penaltyLeft(A) > 0);
  assert.equal(again.inflight(B), 1);
  assert.equal(again.state.reverts.length, 1);
  writeFileSync(path, "{torn");
  assert.deepEqual(loadBook(path), emptyBook());
  // health.mjs's reverted records (rc3: with tx hash + block time) feed the breaker
  const hs = join(dir, "health-state.json");
  writeFileSync(hs, JSON.stringify({ bundles: [{ b: 1, s: "reverted", wei: "1", h: h(7).toUpperCase().replace("0X", "0x"), t: 100 },
    { b: 2, s: "reverted", wei: "1" }, { b: 3, s: "ok", wei: "0", h: h(8), t: 101 }] }));
  assert.deepEqual(healthReverts(hs), [{ h: h(7), t: 100_000 }]);
  assert.deepEqual(healthReverts(hs, 50_000), [{ h: h(7), t: 50_000 }]); // a block time ahead of our clock counts as now
  assert.deepEqual(healthReverts(join(dir, "missing.json")), []);
});

test("guard: the book is consulted before any chain read; sends are tracked from Alto's answer", async () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now });
  b.strike(A, "x");
  let reads = 0;
  const call = { jsonrpc: "2.0", id: 3, method: "eth_sendUserOperation",
    params: [op(A, { signature: "0x" + "00".repeat(31) + "00" + "00".repeat(31) + "40" + "00".repeat(32) }), "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789"] };
  const r = await guardCall(call, { paymaster: PM, rpcUrl: "x", chainId: 42220n, book: b, read: async () => { reads++; return "0x"; } });
  assert.match(r.error.message, /paused/);
  assert.equal(r.error.code, -32005);
  assert.equal(reads, 0);
  const body = [{ id: 1, method: "eth_chainId" }, { id: "a", method: "eth_sendUserOperation", params: [op(B)] }, { id: 9, method: "eth_sendUserOperation", params: [op(C)] }];
  const res = [{ id: 9, error: { message: "AA25" } }, { id: 1, result: "0xa4ec" }, { id: "a", result: h(4) }];
  assert.deepEqual(sendResults(body, res).map((x) => [x.call.params[0].sender, x.hash]), [[B, h(4)], [C, null]]);
});

test("client IP: X-Real-IP only from a loopback peer", () => {
  const req = (peer, xri) => ({ socket: { remoteAddress: peer }, headers: xri ? { "x-real-ip": xri } : {} });
  assert.equal(clientIp(req("127.0.0.1", "203.0.113.7")), "203.0.113.7");
  assert.equal(clientIp(req("::ffff:127.0.0.1", "2001:db8::1")), "2001:db8::1");
  assert.equal(clientIp(req("198.51.100.2", "203.0.113.7")), "198.51.100.2"); // not our caddy: header ignored
  assert.equal(clientIp(req("127.0.0.1", "evil, 1.2.3.4")), "127.0.0.1"); // garbage: the peer
  assert.equal(clientIp(req("127.0.0.1")), "127.0.0.1");
});

// --- verify/v1-rc3-guard ----------------------------------------------------
const { encodeAbiParameters } = require("viem");
const wrap = (ownerIndex) => encodeAbiParameters([{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }],
  [{ ownerIndex, signatureData: "0x" + "ab".repeat(65) }]);

test("in-flight: a stranger's pending requests naming a member do not hold the member's slots", () => {
  const b = makeBook({ paymaster: PM, now: clock().now, cfg: { maxInflight: 4 } });
  // the attacker (6.6.6.6) keeps 4 junk-signature ops for A on their way to Alto
  assert.equal(b.reserve([op(A), op(A), op(A), op(A)], "6.6.6.6"), null);
  assert.match(b.admit(op(A), "6.6.6.6"), /too many pending/); // the attacker's own requests are capped
  assert.equal(b.admit(op(A), "203.0.113.7"), null); // the member, from its own IP, is not
  assert.equal(b.reserve([op(A)], "203.0.113.7"), null);
  // ops Alto ACCEPTED (valid signatures) count for everyone
  for (let i = 1; i <= 4; i++) b.track(h(i), op(A));
  assert.match(b.admit(op(A), "198.51.100.1"), /too many pending/);
  b.release([op(A), op(A), op(A), op(A)], "6.6.6.6");
  b.release([op(A)], "203.0.113.7");
  assert.equal(b.reserved.size, 0);
  assert.equal(b.inflight(A, "6.6.6.6"), 4);
});

test("penalty is held per signing key: a recovered account's new owner is not paused by the old key", () => {
  const b = makeBook({ paymaster: PM, now: clock().now });
  b.strike(penaltyKey(op(A, { signature: wrap(0n) })), "AA23 reverted"); // old key, removed by RecoveryModule.execute
  assert.match(b.admit(op(A, { signature: wrap(0n) })), /paused/);
  assert.equal(b.admit(op(A, { signature: wrap(2n) })), null); // the new passkey
  assert.equal(penaltyKey(op(A, { signature: "0x" })), A); // not a wrapper: the sender
  b.strike(A, "legacy entry"); // a sender-wide entry (an rc3 state file) still pauses every key
  assert.match(b.admit(op(A, { signature: wrap(2n) })), /paused/);
});

test("tracker: AA25 blames a USED nonce, not a gap behind a dropped op, nor a failed nonce read", async () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now });
  const key = 7n << 64n;
  const used = op(A, { nonce: `0x${(key + 3n).toString(16)}`, signature: wrap(0n) }); // account is at 5: 3 was used
  const gap = op(B, { nonce: `0x${(key + 6n).toString(16)}`, signature: wrap(0n) }); // account is at 5: 5 was dropped first
  const unknown = op(C, { nonce: `0x${(key + 9n).toString(16)}`, signature: wrap(0n) });
  b.track(h(1), used); b.track(h(2), gap); b.track(h(3), unknown);
  const asked = [];
  const pass = makeTracker(b, { now: c.now, statuses: async (hs) => hs.map(() => ({ status: "rejected" })),
    simulate: async () => failedOp("AA25 invalid account nonce"), receipt: async () => null,
    nonceOf: async (s, k) => { asked.push([s, k]); if (s === C) throw new Error("rpc down"); return key + 5n; } });
  await pass();
  assert.ok(b.penaltyLeft(`${A}#0`) > 0);
  assert.equal(b.penaltyLeft(`${B}#0`), 0);
  assert.equal(b.penaltyLeft(`${C}#0`), 0);
  assert.deepEqual(asked.map(([, k]) => k), [7n, 7n, 7n]);
});

test("breaker: a known sender that is struck is no longer known", () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now });
  b.included(B);
  for (let i = 0; i < 5; i++) b.noteRevert(h(i));
  assert.equal(b.admit(op(B, { signature: wrap(1n) })), null);
  b.strike(penaltyKey(op(B, { signature: wrap(0n) })), "AA25");
  assert.equal(b.isGood(B), false);
  assert.match(b.admit(op(B, { signature: wrap(1n) })), /protective mode/); // even with its other key
  b.included(B);
  assert.equal(b.admit(op(B, { signature: wrap(1n) })), null);
});

test("state: strike histories are bounded, and malformed entries are dropped on load", () => {
  const c = clock();
  const b = makeBook({ paymaster: PM, now: c.now, cfg: { maxSenders: 3 } });
  for (const i of [1, 2, 3]) b.strike(`0x${String(i).repeat(40)}`, "x");
  c.t += 11 * MIN; // senders 1..3 are past their 10 min (their strikes are still remembered)
  for (const i of [4, 5, 6]) b.strike(`0x${String(i).repeat(40)}`, "x");
  b.prune();
  const left = Object.keys(b.state.senders);
  assert.equal(left.length, 3);
  for (const s of ["4", "5", "6"]) assert.ok(left.includes(`0x${s.repeat(40)}`), s); // active penalties are kept
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const path = join(dir, "bundler-guard.json");
  writeFileSync(path, JSON.stringify({ senders: { [A]: {}, [B]: { strikes: "x", until: 1 }, [C]: { strikes: [1], until: 2 } } }));
  assert.deepEqual(Object.keys(loadBook(path).senders), [C]);
});
