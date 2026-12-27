// Run: node --test ops/prod/health.test.mjs
// The pure parts of health.mjs: one-shot event notices kept in a state file,
// and the paymaster burn-rate / days-left rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAY, HANDLE_OPS, tankNotices, addGas, backingNotices, balanceBurnPerDay, balanceDropWithin, bundleSummary, burnPerDay, classifyExecutorTx, depositDays, emptyState,
  eventNotices, flushAlerts, loadState, noteBundles, pruneSeen, ranges, redact, sampleBalance, saveState, scanExecutorTxs,
} from "./health-lib.mjs";

const ACCT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const SARRAF = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const log = (eventName, args, tx = "0xaa") => ({ eventName, args, transactionHash: tx });

test("a new recovery alerts once, even when its block is re-scanned or the process restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "health-"));
  const path = join(dir, "health-state.json");
  const s = loadState(path);
  const logs = [log("RecoveryInitiated", { account: ACCT, sarraf: SARRAF, readyAt: 1_800_000_000n })];
  const first = eventNotices(logs, s);
  assert.equal(first.length, 1);
  assert.match(first[0], /NEW RECOVERY on 0x3C44/);
  assert.match(first[0], /2027-01-15T08:00:00Z/);
  assert.deepEqual(eventNotices(logs, s), []); // reorg-margin re-scan
  saveState(path, s);
  assert.deepEqual(eventNotices(logs, loadState(path)), []); // next cron run
  // A NEW recovery on the same account (new tx) is news again.
  assert.equal(eventNotices([log("RecoveryInitiated", { account: ACCT, sarraf: SARRAF, readyAt: 1n }, "0xbb")], s).length, 1);
});

test("a recovery or payout already closed later in the same scan is not alerted", () => {
  const s = emptyState();
  const n = eventNotices([
    log("RecoveryInitiated", { account: ACCT, sarraf: SARRAF, readyAt: 1n }, "0x01"),
    log("RecoveryCancelled", { account: ACCT.toLowerCase() }, "0x02"),
    log("PayoutProposed", { id: 0n, to: SARRAF, amount: 5_000_000n, readyAt: 1n, reason: "" }, "0x03"),
    log("PayoutExecuted", { id: 0n, to: SARRAF, amount: 5_000_000n }, "0x04"),
    log("PayoutProposed", { id: 1n, to: SARRAF, amount: 7_250_000n, readyAt: 1_800_000_000n, reason: "dev grant" }, "0x05"),
  ], s, { fmtUsdt: (v) => (Number(v) / 1e6).toFixed(2) });
  assert.deepEqual(n, [`FeeTreasury payout #1 scheduled: 7.25 USDT to ${SARRAF}, executable 2027-01-15T08:00:00Z (dev grant)`]);
});

test("pause alerts once per pause", () => {
  const s = emptyState();
  assert.equal(eventNotices([log("Paused", { until: 1_800_000_000n })], s).length, 1);
  assert.equal(eventNotices([log("Paused", { until: 1_800_000_000n })], s).length, 0);
  assert.equal(eventNotices([log("Paused", { until: 1_900_000_000n })], s).length, 1);
});

test("a torn state file starts fresh instead of crashing monitoring", () => {
  const path = join(mkdtempSync(join(tmpdir(), "health-")), "s.json");
  writeFileSync(path, "{not json");
  assert.deepEqual(loadState(path), emptyState());
});

test("old alert keys are pruned", () => {
  const s = emptyState();
  s.seen = { old: 0, recent: 100 * DAY };
  pruneSeen(s, 100 * DAY);
  assert.deepEqual(Object.keys(s.seen), ["recent"]);
});

test("burn rate is the faster of the 7-day average and the last 24h", () => {
  const now = 10 * DAY;
  const E = 10n ** 18n;
  const s = emptyState();
  addGas(s, [[now - 8 * DAY, (100n * E).toString()], [now - 3 * DAY, (14n * E).toString()]], now);
  assert.equal(s.gas.length, 1); // >7 days dropped
  assert.equal(burnPerDay(s.gas, now), 2n * E); // 14 / 7
  addGas(s, [[now - 60, (5n * E).toString()]], now);
  assert.equal(burnPerDay(s.gas, now), 5n * E); // today's burst wins
  assert.equal(depositDays(20n * E, 5n * E), 4);
  assert.equal(depositDays(20n * E, 0n), Infinity);
});

test("block ranges are inclusive and bounded", () => {
  assert.deepEqual([...ranges(0n, 25n, 10n)], [[0n, 9n], [10n, 19n], [20n, 25n]]);
  assert.deepEqual([...ranges(5n, 5n, 10n)], [[5n, 5n]]);
});

// ---- verify/v1-rc1-offchain review findings ----
test("a one-shot notice is NOT lost when the webhook is down: it is re-sent next run", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "health-")), "s.json");
  const s = loadState(path);
  const notes = eventNotices([log("RecoveryInitiated", { account: ACCT, sarraf: SARRAF, readyAt: 1_800_000_000n })], s);
  assert.equal(notes.length, 1);
  const down = async () => { throw new Error("webhook unreachable"); };
  assert.equal(await flushAlerts(s, [], notes, down), false);
  saveState(path, s);
  // Next cron run: the block is past the reorg margin, so no new notice; the pending one goes out.
  const s2 = loadState(path);
  assert.deepEqual(eventNotices([], s2), []);
  const sent = [];
  assert.equal(await flushAlerts(s2, ["indexer: lagging"], [], async (t) => (sent.push(t), true)), true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /indexer: lagging/);
  assert.match(sent[0], /NEW RECOVERY on 0x3C44/);
  assert.deepEqual(s2.pending, []);
  // A non-2xx answer is a failure too.
  const s3 = emptyState();
  assert.equal(await flushAlerts(s3, [], ["x"], async () => false), false);
  assert.deepEqual(s3.pending, ["x"]);
});

test("error text never carries the RPC URL (API key) or the webhook URL", () => {
  const rpc = "https://celo-mainnet.example-rpc.io/v2/SECRETAPIKEY123";
  const hook = "https://hooks.example.com/services/T000/B000/XXXXSECRET";
  const viemMsg = `HTTP request failed.\n\nURL: ${rpc}\nRequest body: {"method":"eth_blockNumber"}\n\nDetails: fetch failed`;
  const out = redact(viemMsg, [rpc, hook]);
  assert.doesNotMatch(out, /SECRETAPIKEY123/);
  assert.match(out, /HTTP request failed/);
  assert.doesNotMatch(redact(`posting to ${hook}?x=1 failed`), /XXXXSECRET/);
  assert.doesNotMatch(redact("https://user:pw@rpc.example.org/key"), /pw|key/);
  assert.match(redact("https://rpc.example.org/key"), /rpc\.example\.org/);
});

// ---- rc2: reverted bundles + executor burn ----
const EP = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
const EXEC = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720";
const OTHER_BUNDLER = "0x1111111111111111111111111111111111111111";
const GWEI = 10n ** 9n;

/**
 * A fake chain: txs [{hash, block, from, to, input, ok, empty}]. A landed
 * handleOps emits BeforeExecution, plus a UserOperationEvent unless `empty`
 * (handleOps([]) emits BeforeExecution only).
 */
function fakeChain(txs) {
  const calls = { getLogs: [], getBlock: 0, getTransaction: 0, inFlight: 0, maxInFlight: 0 };
  const bundle = (t) => t.to === EP && t.input.startsWith(HANDLE_OPS);
  return {
    calls,
    async getLogs({ address, events, fromBlock, toBlock }) {
      assert.equal(address, EP);
      assert.deepEqual(events.map((e) => e.name), ["BeforeExecution", "UserOperationEvent"]);
      assert.ok(toBlock - fromBlock + 1n <= 5000n, `log page of ${toBlock - fromBlock + 1n} blocks (forno's limit is 5,000)`);
      calls.getLogs.push([fromBlock, toBlock]);
      return txs.filter((t) => bundle(t) && t.ok && BigInt(t.block) >= fromBlock && BigInt(t.block) <= toBlock)
        .flatMap((t) => [
          { eventName: "BeforeExecution", transactionHash: t.hash, blockNumber: BigInt(t.block) },
          ...(t.empty ? [] : [{ eventName: "UserOperationEvent", transactionHash: t.hash, blockNumber: BigInt(t.block) }]),
        ]);
    },
    async getTransaction({ hash }) {
      calls.getTransaction++;
      calls.maxInFlight = Math.max(calls.maxInFlight, ++calls.inFlight);
      await new Promise((r) => setTimeout(r, 1));
      calls.inFlight--;
      const t = txs.find((x) => x.hash === hash);
      return { ...t, blockNumber: BigInt(t.block) };
    },
    async getBlock({ blockNumber }) {
      calls.getBlock++;
      return { number: blockNumber, timestamp: 1_700_000_000n + blockNumber, transactions: txs.filter((t) => BigInt(t.block) === blockNumber) };
    },
    async getTransactionReceipt({ hash }) {
      const t = txs.find((x) => x.hash === hash);
      return { status: t.ok ? "success" : "reverted", gasUsed: 189_000n, effectiveGasPrice: 200n * GWEI };
    },
  };
}
const hx = (i) => `0x${i.toString(16).padStart(64, "0")}`;
const handleOps = (i, block, ok, from = EXEC) => ({ hash: hx(i), block, from, to: EP, input: `${HANDLE_OPS}00ab`, ok });

test("reverted handleOps of OUR executor are found and priced; landed ones and other bundlers' are not counted", async () => {
  const txs = [
    handleOps(1, 100, true), handleOps(2, 105, false), handleOps(3, 105, true, OTHER_BUNDLER),
    handleOps(4, 6_200, false), handleOps(5, 6_300, false, OTHER_BUNDLER),
    { hash: hx(6), block: 6_400, from: EXEC, to: EXEC, input: "0x", ok: true }, // not a bundle
    handleOps(7, 9_000, true),
  ];
  const c = fakeChain(txs);
  const recs = await scanExecutorTxs(c, { executor: EXEC.toLowerCase(), entryPoint: EP, from: 1n, to: 10_000n, sent: 5n, scanMax: 20_000n });
  assert.deepEqual(c.calls.getLogs, [[1n, 5000n], [5001n, 10_000n]]); // 5,000-block pages
  const by = (s) => recs.filter((r) => r.s === s);
  assert.equal(by("ok").length, 2);
  assert.deepEqual(by("reverted").map((r) => r.b), [105, 6_200]);
  assert.equal(by("other").length, 1);
  assert.equal(by("reverted")[0].wei, (189_000n * 200n * GWEI).toString());
  const s = emptyState();
  noteBundles(s, recs, 10_000n, 4000n);
  const sum = bundleSummary(s, 10_000n, 4000n);
  assert.equal(sum.reverted, 1); // block 105 is outside the last 4,000 blocks
  assert.equal(sum.ok, 1);
  assert.equal(sum.wastedWei, 189_000n * 200n * GWEI);
});

test("when the nonce is explained by landed bundles, no block is read", async () => {
  const c = fakeChain([handleOps(1, 10, true), handleOps(2, 11, true)]);
  const recs = await scanExecutorTxs(c, { executor: EXEC, entryPoint: EP, from: 1n, to: 300n, sent: 2n });
  assert.equal(recs.length, 2);
  assert.equal(c.calls.getBlock, 0);
  assert.deepEqual(await scanExecutorTxs(c, { executor: EXEC, entryPoint: EP, from: 1n, to: 300n, sent: 0n }), []);
});

test("a gap longer than the scan limit is reported as unverified (and still alerts), not read block by block", async () => {
  const c = fakeChain([handleOps(1, 10, true), handleOps(2, 20, false), handleOps(3, 30, false), handleOps(4, 40, false)]);
  const recs = await scanExecutorTxs(c, { executor: EXEC, entryPoint: EP, from: 1n, to: 5_000n, sent: 4n, scanMax: 1_200n });
  assert.equal(c.calls.getBlock, 0);
  assert.equal(recs.filter((r) => r.s === "unverified").length, 3);
  const s = emptyState();
  noteBundles(s, recs, 5_000n, 3600n);
  const sum = bundleSummary(s, 5_000n, 3600n);
  assert.ok(sum.reverted + sum.unverified > 2); // health.mjs default MAX_REVERTED_BUNDLES=2
});

test("the bundle window drops old records and survives a state round-trip", () => {
  const path = join(mkdtempSync(join(tmpdir(), "health-")), "s.json");
  const s = loadState(path);
  s.exec = { block: "500", nonce: "7" };
  noteBundles(s, [{ b: 100, s: "reverted", wei: "5" }, { b: 450, s: "reverted", wei: "7" }, { b: 460, s: "ok", wei: "0" }], 500n, 100n);
  saveState(path, s);
  const t = loadState(path);
  assert.deepEqual(t.exec, { block: "500", nonce: "7" });
  assert.deepEqual(bundleSummary(t, 500n, 100n), { ok: 1, reverted: 1, unverified: 0, other: 0, wastedWei: 7n });
  noteBundles(t, [], 600n, 100n);
  assert.equal(t.bundles.length, 0);
  assert.equal(classifyExecutorTx({ to: EP, input: "0xdeadbeef" }, { status: "reverted" }, EP), "other");
  assert.equal(classifyExecutorTx({ to: EP.toLowerCase(), input: HANDLE_OPS }, { status: "reverted" }, EP), "reverted");
  // a garbled exec entry starts a fresh baseline instead of a bogus nonce delta
  writeFileSync(path, JSON.stringify({ exec: { block: "x", nonce: 1 } }));
  assert.equal(loadState(path).exec, null);
});

test("executor burn counts balance drops only; a refill is not negative burn", () => {
  const E = 10n ** 18n;
  const now = 10 * DAY;
  const s = emptyState();
  sampleBalance(s, now - 9 * DAY, 100n * E); // dropped: older than 7 days
  sampleBalance(s, now - 3 * DAY, 30n * E);
  sampleBalance(s, now - 2 * DAY, 23n * E); // -7
  sampleBalance(s, now - 2 * DAY + 60, 50n * E); // refill +27: ignored
  sampleBalance(s, now - 3600, 50n * E);
  sampleBalance(s, now - 60, 44n * E); // -6 in the last 24h
  assert.equal(s.execBalance.length, 5);
  assert.equal(balanceBurnPerDay(s.execBalance, now), 6n * E); // the 24h burst (6) beats the 7-day average (13/7)
  assert.equal(depositDays(44n * E, 6n * E), 7.33);
  const flat = emptyState();
  sampleBalance(flat, now - 600, 20n * E);
  sampleBalance(flat, now, 21n * E);
  assert.equal(balanceBurnPerDay(flat.execBalance, now), 0n);
});

// ---- rc3 ----
test("anyone's empty handleOps([]) costs no lookup; foreign bundles are looked up boundedly and the scan stops once explained", async () => {
  const spam = Array.from({ length: 500 }, (_, i) => ({ ...handleOps(1000 + i, 10 + i, true, OTHER_BUNDLER), empty: true }));
  const foreign = Array.from({ length: 40 }, (_, i) => handleOps(5000 + i, 600 + i, true, OTHER_BUNDLER));
  const ours = [handleOps(1, 5, true), handleOps(2, 6, true)];
  const c = fakeChain([...ours, ...spam, ...foreign]);
  const recs = await scanExecutorTxs(c, { executor: EXEC, entryPoint: EP, from: 1n, to: 1_000n, sent: 2n });
  assert.equal(recs.filter((r) => r.s === "ok").length, 2);
  assert.ok(c.calls.getTransaction <= 8, `${c.calls.getTransaction} lookups`); // one batch of 8: ours explain the nonce; no spam lookup
  assert.equal(c.calls.getBlock, 0);

  // Ours AFTER 40 foreign bundles: looked up 8 at a time, never the 500 empty ones.
  const c2 = fakeChain([...spam, ...foreign, handleOps(3, 900, true)]);
  const r2 = await scanExecutorTxs(c2, { executor: EXEC, entryPoint: EP, from: 1n, to: 1_000n, sent: 1n });
  assert.equal(r2.filter((r) => r.s === "ok").length, 1);
  assert.equal(c2.calls.getTransaction, 41);
  assert.ok(c2.calls.maxInFlight <= 8 && c2.calls.maxInFlight > 1, `concurrency ${c2.calls.maxInFlight}`);

  // A flood of non-empty foreign bundles: capped at lookupMax, the rest is the
  // bounded block scan of the executor's own txs, which still finds ours.
  const flood = Array.from({ length: 300 }, (_, i) => handleOps(9000 + i, 10 + i, true, OTHER_BUNDLER));
  const c3 = fakeChain([...flood, handleOps(4, 400, true), handleOps(5, 401, false)]);
  const r3 = await scanExecutorTxs(c3, { executor: EXEC, entryPoint: EP, from: 1n, to: 500n, sent: 2n, lookupMax: 50 });
  assert.equal(c3.calls.getTransaction, 50);
  assert.equal(r3.filter((r) => r.s === "ok").length, 1);
  const rev = r3.filter((r) => r.s === "reverted");
  assert.equal(rev.length, 1);
  assert.equal(rev[0].h, hx(5)); // tx hash + block time for bundler-guard's breaker
  assert.equal(rev[0].t, 1_700_000_401);
});

test("fast burn: drops within the window only, refills ignored", () => {
  const E = 10n ** 18n;
  const now = 10 * DAY;
  const s = emptyState();
  sampleBalance(s, now - 7200, 50n * E);
  sampleBalance(s, now - 3700, 45n * E); // -5, but before the 1h window
  sampleBalance(s, now - 3000, 44n * E); // -1
  sampleBalance(s, now - 1800, 60n * E); // refill
  sampleBalance(s, now - 600, 58n * E); // -2
  sampleBalance(s, now, 57n * E); // -1
  assert.equal(balanceDropWithin(s.execBalance, now, 3600), 4n * E);
  assert.ok(balanceDropWithin(s.execBalance, now, 3600) > 2n * E); // env.sh default: 2 CELO / 60 min → alerts
  // the days-of-burn rule alone would not fire yet: 57 CELO at this burn lasts > 3 days
  assert.ok(depositDays(57n * E, balanceBurnPerDay(s.execBalance, now)) > 3);
});

// ---- certified desks below the exit line (evaluateFor is maintainer-only) ----
test("a drained certified desk alerts once per episode, pointing at the runbook", () => {
  const path = join(mkdtempSync(join(tmpdir(), "health-")), "s.json");
  const s = loadState(path);
  const desk = (twab, certified = true) => [{ address: SARRAF, certified, twab, threshold: 900_000_000n }];
  const fmtUsdt = (v) => (Number(v) / 1e6).toFixed(2);
  assert.deepEqual(backingNotices(desk(900_000_000n), s, { fmtUsdt }), []); // AT the line is not low (contract: strictly below)
  const first = backingNotices(desk(899_999_999n), s, { fmtUsdt });
  assert.equal(first.length, 1);
  assert.match(first[0], new RegExp(SARRAF));
  assert.match(first[0], /below the exit line 900\.00 USDT/);
  assert.match(first[0], /ops\/prod\/README\.md "Decertifying a drained desk"/);
  assert.match(readFileSync(new URL("./README.md", import.meta.url), "utf8"), /^### Decertifying a drained desk/m);
  saveState(path, s);
  const t = loadState(path);
  assert.deepEqual(backingNotices(desk(1n), t), []); // next cron run
  assert.deepEqual(backingNotices([], t), []); // indexer lists nothing for a run
  assert.deepEqual(backingNotices(desk(1n), t), []);
  backingNotices(desk(1_000_000_000n), t); // recovered
  assert.equal(backingNotices(desk(1n), t).length, 1); // a new episode
  assert.deepEqual(backingNotices(desk(1n, false), t), []); // decertified: done
  assert.deepEqual(t.lowBacking, {});
});

test("an empty tank is noticed once per episode", () => {
  const state = {};
  const desk = (tank) => [{ address: "0x" + "ab".repeat(20), tank }];
  const opts = { min: 100n, sym: "CELO", fmt: String };
  assert.equal(tankNotices(desk(500n), state, opts).length, 0);
  assert.equal(tankNotices(desk(5n), state, opts).length, 1);
  assert.equal(tankNotices(desk(5n), state, opts).length, 0);
  assert.equal(tankNotices(desk(500n), state, opts).length, 0);
  assert.equal(tankNotices(desk(0n), state, opts).length, 1);
});

test("cost claims and payments, charge raises, charity and swap changes alert once", () => {
  const s = emptyState();
  const logs = [
    log("ClaimFiled", { id: 0n, amount: 5_000_000n, endsAt: 1_800_000_000n, link: "https://x.example" }, "0x10"),
    log("ClaimPaid", { id: 0n, to: SARRAF, amount: 5_000_000n }, "0x11"),
    log("IssuanceFeeRaiseScheduled", { bps: 20n, effectiveAt: 1_800_000_000n }, "0x12"),
    log("CharityListProposed", { wallets: [SARRAF], effectiveAt: 1_800_000_000n }, "0x13"),
    log("SwapProposed", { swap: ACCT, effectiveAt: 1_800_000_000n }, "0x14"),
  ];
  assert.equal(eventNotices(logs, s).length, 5);
  assert.equal(eventNotices(logs, s).length, 0);
});
