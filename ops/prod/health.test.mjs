// Run: node --test ops/prod/health.test.mjs
// The pure parts of health.mjs: one-shot event notices kept in a state file,
// and the paymaster burn-rate / days-left rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAY, addGas, burnPerDay, depositDays, emptyState, eventNotices, flushAlerts, loadState, pruneSeen, ranges, redact, saveState,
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
