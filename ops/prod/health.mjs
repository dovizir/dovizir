#!/usr/bin/env node
// health.mjs — run every 5 min from cron. Checks the things that strand users
// when they fail, prints one line each, exits non-zero on any failure, and (if
// ALERT_WEBHOOK_URL is set) POSTs a short JSON alert {text}.
//   APP_URL       https://dovizir.com            (expects 200)
//   INDEXER_URL   https://dovizir.com/_indexer   (expects /health, lag <= MAX_LAG blocks, default 50)
//   BUNDLER_URL   https://dovizir.com/_bundler/rpc
//   RPC_URL       chain RPC         DEPLOYMENT  path to deployments/<chainId>.json
//   EXECUTOR      bundler executor address (alert below MIN_EXECUTOR, native coin)
//   UTILITY       bundler utility address  (alert below MIN_UTILITY, native coin)
//   MIN_PAYMASTER alert threshold for the paymaster deposit, native coin
//   MIN_PAYMASTER_DAYS  alert when the deposit covers fewer days of burn (default 7)
//   MAX_REVERTED_BUNDLES  alert when more of the executor's handleOps txs REVERTED
//                 in the last REVERT_WINDOW_BLOCKS blocks (defaults 2 / 3600, ~1h on Celo)
//   MIN_EXECUTOR_DAYS  alert when the executor balance covers fewer days of its
//                 own burn (default 3; burn = balance drops, top-ups ignored)
//   EXECUTOR_FAST_BURN / EXECUTOR_FAST_BURN_WINDOW_MIN  alert when the executor's
//                 balance dropped by more than this within the window (default
//                 2 CELO / 60 min; set in ops/prod/env.sh)
//   ACK_PAYOUTS   comma-separated FeeTreasury payout ids you proposed and have
//                 checked (silences them; any OTHER pending payout still alerts)
//   HEALTH_STATE  JSON state file (default: health-state.json in $PROD_LOGS, next to health.log)
//   Defaults: Celo (42220/11142220) 200 / 20 / 5 CELO (~4k sponsored ops of headroom);
//   ETH chains 0.05 / 0.02 / 0.01 ETH. (MIN_*_ETH are still read as aliases.)
//
// Certified desks (listed by the indexer) below SarrafRegistry.exitThreshold()
// send a one-shot notice: the maintainer has to call evaluateFor by hand.
// Event notices (alerted ONCE each, keys kept in HEALTH_STATE): a new pending
// passkey recovery (RecoveryModule.RecoveryInitiated — a member may not notice
// a malicious sarraf's 72h recovery), a FeeTreasury payout proposed (7-day
// delay), and a pause. Level checks (deposit, balances, lag, paused) alert on
// every run while they fail, as before.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  addGas, backingNotices, balanceBurnPerDay, balanceDropWithin, bundleSummary, burnPerDay, depositDays, eventNotices, flushAlerts, loadState, noteBundles,
  pruneSeen, ranges, redact, sampleBalance, saveState, scanExecutorTxs, tankNotices,
} from "./health-lib.mjs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, parseAbi, formatEther, formatUnits, parseEther, parseEventLogs } = require("viem");

const env = process.env;
const pub = createPublicClient({ transport: http(env.RPC_URL) });
const dep = JSON.parse(readFileSync(env.DEPLOYMENT, "utf8"));
const celo = [42220, 11142220].includes(Number(dep.chainId));
const SYM = celo ? "CELO" : "ETH";
const MIN_PM = env.MIN_PAYMASTER ?? env.MIN_PAYMASTER_ETH ?? (celo ? "20" : "0.05");
// A desk below this cannot sponsor a payment (the reservation is about 0.5 CELO).
const MIN_TANK = env.MIN_TANK ?? (celo ? "1" : "0.001");
const MIN_EX = env.MIN_EXECUTOR ?? env.MIN_EXECUTOR_ETH ?? (celo ? "20" : "0.02");
const MIN_UT = env.MIN_UTILITY ?? (celo ? "5" : "0.01");
const MIN_DAYS = Number(env.MIN_PAYMASTER_DAYS ?? "7");
const MAX_LAG = BigInt(env.MAX_LAG ?? "50");
const STATE = env.HEALTH_STATE ?? join(env.PROD_LOGS ?? ".", "health-state.json");
// eth_getLogs page size. forno.celo.org refuses ranges over 5,000 blocks
// ("max block range 5000"; found by the dress rehearsal), so stay under it.
const CHUNK = BigInt(env.LOG_CHUNK ?? "5000");
// First run only: how far back to look for events (~8 days of 1s Celo blocks,
// longer than the 72h recovery and 7-day payout windows).
const LOOKBACK = BigInt(env.HEALTH_LOOKBACK_BLOCKS ?? "700000");
const REORG = 20n;
const MAX_REVERTED = Number(env.MAX_REVERTED_BUNDLES ?? "2");
const REVERT_WINDOW = BigInt(env.REVERT_WINDOW_BLOCKS ?? "3600");
// Blocks health.mjs will read one by one to find reverted bundles (only when
// the executor's nonce moved more than its landed bundles explain): ~4 cron runs.
const SCAN_MAX = BigInt(env.REVERT_SCAN_MAX_BLOCKS ?? "1200");
const MIN_EX_DAYS = Number(env.MIN_EXECUTOR_DAYS ?? "3");
// rc3 fast-burn rule (env.sh): more than EXECUTOR_FAST_BURN native coin dropped
// from the executor within EXECUTOR_FAST_BURN_WINDOW_MIN minutes.
const FAST_BURN = env.EXECUTOR_FAST_BURN ?? (celo ? "2" : "0.002");
const FAST_WINDOW_MIN = Number(env.EXECUTOR_FAST_BURN_WINDOW_MIN ?? "60");
const problems = [];
const notices = [];
// Error text goes to health.log AND to the third-party webhook: viem errors
// embed the RPC URL (the paid API key), so every message is redacted.
const SECRETS = [env.RPC_URL, env.ALERT_WEBHOOK_URL];
const check = async (name, fn) => {
  try { const msg = await fn(); console.log(`ok   ${name}: ${msg}`); }
  catch (e) { const m = redact(`${name}: ${e?.shortMessage ?? e?.message ?? e}`, SECRETS); console.log(`FAIL ${m}`); problems.push(m); }
};
const timed = (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(10_000) });
const ZERO = "0x0000000000000000000000000000000000000000";
const has = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && a !== ZERO;

const eventsAbi = parseAbi([
  "event RecoveryInitiated(address indexed account, address indexed sarraf, bytes32 x, bytes32 y, uint64 readyAt)",
  "event RecoveryCancelled(address indexed account)",
  "event RecoveryExecuted(address indexed account, bytes32 x, bytes32 y)",
  "event DovizirRecoveryInitiated(address indexed account, address indexed recoverer, bytes32 x, bytes32 y, uint64 readyAt)",
  "event DovizirRecoveryCancelled(address indexed account)",
  "event DovizirRecovererChanged(address indexed recoverer)",
  "event PayoutProposed(uint256 indexed id, address indexed to, uint256 amount, uint64 readyAt, string reason)",
  "event PayoutCancelled(uint256 indexed id)",
  "event PayoutExecuted(uint256 indexed id, address indexed to, uint256 amount)",
  "event Paused(uint64 until)",
  "event IssuanceFeeRaiseScheduled(uint256 bps, uint64 effectiveAt)",
  "event ClaimFiled(uint256 indexed id, uint256 amount, bytes32 docHash, string link, string note, uint64 endsAt, uint256 totalBacking)",
  "event ClaimPaid(uint256 indexed id, address indexed to, uint256 amount)",
  "event CharityListProposed(address[] wallets, uint16[] shareBps, string[] names, uint64 effectiveAt)",
  "event SwapProposed(address indexed swap, uint64 effectiveAt)",
]);
const sponsoredEvent = parseAbi(["event Sponsored(address indexed sender, address indexed sarraf, uint256 actualGasCost)"])[0];

const state = loadState(STATE);
// A dead RPC must ALERT, not crash the run before the webhook (and print the key).
let head = null;
await check("rpc", async () => { head = await pub.getBlockNumber(); return `head ${head}`; });
const needHead = () => { if (head === null) throw new Error("skipped: no chain head (rpc down)"); return head; };

await check("app", async () => { const r = await timed(env.APP_URL); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); return "200"; });
await check("indexer", async () => {
  const r = await timed(`${env.INDEXER_URL}/health`); if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const h = await r.json();
  const last = BigInt(h.lastSyncedBlock ?? 0); const lag = needHead() - last;
  if (lag > MAX_LAG) throw new Error(`lagging ${lag} blocks (> ${MAX_LAG})`); return `lag ${lag}`;
});
await check("bundler", async () => {
  const r = await timed(env.BUNDLER_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] }) });
  const j = await r.json(); if (!j.result?.some((a) => a.toLowerCase() === dep.entryPoint.toLowerCase())) throw new Error("EntryPoint not served");
  return "serving EntryPoint v0.6";
});

// ---- events since the last run: one-shot notices + the sponsored-gas log ----
await check("events", async () => {
  needHead();
  const from = state.cursor === null ? (head > LOOKBACK ? head - LOOKBACK : 0n) : BigInt(state.cursor) > REORG ? BigInt(state.cursor) - REORG : 0n;
  const watched = [dep.recoveryModule, dep.feeTreasury, dep.costTreasury, dep.protocolGuard].filter(has);
  const now = Math.floor(Date.now() / 1000);
  let found = 0;
  let ops = 0;
  try {
    for (const [a, b] of ranges(from, head, CHUNK)) {
      if (watched.length) {
        const raw = await pub.getLogs({ address: watched, fromBlock: a, toBlock: b });
        const logs = parseEventLogs({ abi: eventsAbi, logs: raw });
        const fresh = eventNotices(logs, state, { fmtUsdt: (v) => formatUnits(v, 6) });
        found += fresh.length;
        notices.push(...fresh);
      }
      // Gas log only after the first run (a first-run backfill would need a
      // block timestamp per log), and only blocks not counted before (the
      // reorg margin is re-scanned for notices, never for gas).
      const gasFrom = state.cursor === null ? null : a > BigInt(state.cursor) ? a : BigInt(state.cursor) + 1n;
      if (has(dep.paymaster) && gasFrom !== null && gasFrom <= b) {
        // Only what the maintainer paid (sarraf = zero): tanks pay the rest.
        const all = await pub.getLogs({ address: dep.paymaster, event: sponsoredEvent, fromBlock: gasFrom, toBlock: b });
        const uo = all.filter((l) => l.args.sarraf === ZERO);
        ops += all.length;
        addGas(state, uo.map((l) => [now, l.args.actualGasCost.toString()]), now);
      }
    }
    state.cursor = head.toString();
  } finally {
    // Saved even when a chunk fails: the alerted keys must survive, so a
    // retry next run never repeats a notice (the cursor only moves on success).
    addGas(state, [], now);
    pruneSeen(state, now);
    saveState(STATE, state);
  }
  return `${found} new notice(s), ${ops} sponsored op(s) since last run`;
});

// Drained desks (audit D-B): evaluateFor is maintainer-only, so someone has to
// be told. Level data is read on-chain; the indexer only supplies the list.
if (has(dep.sarrafRegistry)) await check("desk backing", async () => {
  const rAbi = parseAbi([
    "function isCertified(address) view returns (bool)",
    "function twabOf(address) view returns (uint256)",
    "function exitThreshold() view returns (uint256)",
  ]);
  const read = (functionName, args) => pub.readContract({ address: dep.sarrafRegistry, abi: rAbi, functionName, args });
  const r = await timed(`${env.INDEXER_URL}/sarrafs/certified`); if (!r.ok) throw new Error(`indexer HTTP ${r.status}`);
  const listed = (await r.json()).sarrafs.map((s) => s.address).filter(has);
  const threshold = await read("exitThreshold");
  const desks = await Promise.all(listed.map(async (address) => ({
    address, threshold,
    certified: await read("isCertified", [address]),
    twab: await read("twabOf", [address]),
  })));
  const fresh = backingNotices(desks, state, { fmtUsdt: (v) => formatUnits(v, 6) });
  notices.push(...fresh);
  const low = desks.filter((d) => d.certified && d.twab < d.threshold).length;
  return `${desks.length} certified, ${low} below the exit line (${formatUnits(threshold, 6)} USDT), ${fresh.length} new notice(s)`;
});

const pmAbi = parseAbi([
  "function getDeposit() view returns (uint256)",
  "function maintainerFund() view returns (uint256)",
  "function tankOf(address) view returns (uint256)",
]);
const pm = (functionName, args) => pub.readContract({ address: dep.paymaster, abi: pmAbi, functionName, args });

// Sarrafs pay their own members' gas. A desk whose tank ran dry cannot serve
// them: one notice each time it does. The books must never exceed the deposit.
if (has(dep.sarrafRegistry)) await check("desk tanks", async () => {
  const r = await timed(`${env.INDEXER_URL}/sarrafs/certified`); if (!r.ok) throw new Error(`indexer HTTP ${r.status}`);
  const listed = (await r.json()).sarrafs.map((s) => s.address).filter(has);
  const [deposit, fund, ...tanks] = await Promise.all([pm("getDeposit"), pm("maintainerFund"), ...listed.map((a) => pm("tankOf", [a]))]);
  const owed = tanks.reduce((sum, t) => sum + t, fund);
  if (deposit < owed) throw new Error(`INSOLVENT: deposit ${formatEther(deposit)} below the books ${formatEther(owed)} ${SYM}`);
  const fresh = tankNotices(listed.map((address, i) => ({ address, tank: tanks[i] })), state, { min: parseEther(MIN_TANK), sym: SYM, fmt: formatEther });
  notices.push(...fresh);
  saveState(STATE, state);
  return `${listed.length} desk(s), ${tanks.filter((t) => t < parseEther(MIN_TANK)).length} nearly empty, ${fresh.length} new notice(s)`;
});

await check("maintainer fund", async () => {
  const d = await pm("maintainerFund");
  if (d < parseEther(MIN_PM)) throw new Error(`LOW: ${formatEther(d)} ${SYM} — top up (paymaster deposit())`);
  const burn = burnPerDay(state.gas, Math.floor(Date.now() / 1000));
  const days = depositDays(d, burn);
  if (days < MIN_DAYS) throw new Error(`LOW: ${formatEther(d)} ${SYM} covers ${days} day(s) at ${formatEther(burn)} ${SYM}/day (< ${MIN_DAYS})`);
  return `${formatEther(d)} ${SYM}${burn ? `, ${days} day(s) at ${formatEther(burn)} ${SYM}/day` : ""}`;
});
// Reverted bundles: each one burnt the executor's gas with nothing paid back
// (the same-block flip grief in ops/prod/reputation-repro.sh; unsafe mode cannot
// get the paymaster banned for it, but it can drain the executor).
if (has(env.EXECUTOR) && has(dep.entryPoint)) await check("reverted bundles", async () => {
  needHead();
  const nonce = BigInt(await pub.getTransactionCount({ address: env.EXECUTOR, blockNumber: head }));
  const last = state.exec;
  let records = [];
  if (last && BigInt(last.block) < head) {
    records = await scanExecutorTxs(pub, {
      executor: env.EXECUTOR, entryPoint: dep.entryPoint, from: BigInt(last.block) + 1n, to: head,
      sent: nonce - BigInt(last.nonce), chunk: CHUNK, scanMax: SCAN_MAX,
    });
  }
  state.exec = { block: head.toString(), nonce: nonce.toString() };
  noteBundles(state, records, head, REVERT_WINDOW);
  saveState(STATE, state);
  const s = bundleSummary(state, head, REVERT_WINDOW);
  const line = `${s.reverted} reverted (${formatEther(s.wastedWei)} ${SYM} burnt), ${s.ok} landed` +
    `${s.unverified ? `, ${s.unverified} unverified (gap > ${SCAN_MAX} blocks)` : ""} in the last ${REVERT_WINDOW} blocks` +
    `${last ? "" : " (first run: baseline nonce " + nonce + ")"}`;
  if (s.reverted + s.unverified > MAX_REVERTED) throw new Error(`${line} (> ${MAX_REVERTED}): a validation-flip grief or a bundler fault (see bundler.log)`);
  return line;
});
for (const [name, addr, min] of [["bundler executor", env.EXECUTOR, MIN_EX], ["bundler utility", env.UTILITY, MIN_UT]]) {
  if (addr) await check(name, async () => {
    const b = await pub.getBalance({ address: addr });
    if (b < parseEther(min)) throw new Error(`LOW: ${formatEther(b)} ${SYM} (< ${min})`);
    if (addr !== env.EXECUTOR) return `${formatEther(b)} ${SYM}`;
    // The executor is paid back by every bundle that lands, so a steady drop is
    // reverted bundles or underpriced gas: alert on how long the balance lasts.
    const now = Math.floor(Date.now() / 1000);
    sampleBalance(state, now, b);
    saveState(STATE, state);
    const fast = balanceDropWithin(state.execBalance, now, FAST_WINDOW_MIN * 60);
    if (fast > parseEther(FAST_BURN)) {
      throw new Error(`FAST BURN: ${formatEther(fast)} ${SYM} gone in the last ${FAST_WINDOW_MIN} min (> ${FAST_BURN}), ${formatEther(b)} ${SYM} left: reverted bundles or a gas fault (see bundler.log, guard.log)`);
    }
    const burn = balanceBurnPerDay(state.execBalance, now);
    const days = depositDays(b, burn);
    if (days < MIN_EX_DAYS) throw new Error(`BURNING: ${formatEther(b)} ${SYM} covers ${days} day(s) at ${formatEther(burn)} ${SYM}/day (< ${MIN_EX_DAYS})`);
    return `${formatEther(b)} ${SYM}${burn ? `, burn ${formatEther(burn)} ${SYM}/day (${days} day(s))` : ", no burn"}`;
  });
}
await check("protocol", async () => {
  const p = await pub.readContract({ address: dep.protocolGuard, abi: parseAbi(["function paused() view returns (bool)"]), functionName: "paused" });
  if (p) throw new Error("PAUSED"); return "running";
});

// Audit D-C (level check; the "events" check above also sends a one-shot
// notice when a payout is proposed): the maintainer key alone can pay out the WHOLE InsuranceFund
// (both halves) through FeeTreasury after a 7-day public delay, and only the
// maintainer can cancel. Accepted for launch; this check is the monitoring
// that makes the delay worth something: every pending payout FAILS health
// (so it alerts every run, all week) until it is executed, cancelled, or
// explicitly acknowledged with ACK_PAYOUTS=<id>,<id>. A payout above the
// maintenance half (i.e. one that dips into the overseeing half) is flagged.
if (dep.feeTreasury) await check("treasury payouts", async () => {
  const tAbi = parseAbi([
    "function payoutCount() view returns (uint256)",
    "function payoutOf(uint256 id) view returns ((address to, uint96 amount, uint64 readyAt))",
  ]);
  const fAbi = parseAbi(["function maintenanceShare() view returns (uint256)", "function totalReserves() view returns (uint256)"]);
  const acked = new Set((env.ACK_PAYOUTS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const n = await pub.readContract({ address: dep.feeTreasury, abi: tAbi, functionName: "payoutCount" });
  const maint = await pub.readContract({ address: dep.insuranceFund, abi: fAbi, functionName: "maintenanceShare" });
  const total = await pub.readContract({ address: dep.insuranceFund, abi: fAbi, functionName: "totalReserves" });
  const usd = (v) => (Number(v) / 1e6).toFixed(2);
  const pending = [];
  // Ids are never reused; a done/cancelled payout reads readyAt = 0. The list
  // is short (one entry per maintainer proposal), so a full scan is fine.
  for (let id = 0n; id < n; id++) {
    const p = await pub.readContract({ address: dep.feeTreasury, abi: tAbi, functionName: "payoutOf", args: [id] });
    if (BigInt(p.readyAt) === 0n) continue; // executed or cancelled
    const when = new Date(Number(p.readyAt) * 1000).toISOString();
    const over = BigInt(p.amount) > maint ? " ABOVE MAINTENANCE HALF" : "";
    const all = BigInt(p.amount) >= total && total > 0n ? " = WHOLE FUND" : "";
    pending.push({ id: id.toString(), msg: `#${id} ${usd(p.amount)} USDT -> ${p.to} executable ${when}${over}${all}` });
  }
  const loud = pending.filter((p) => !acked.has(p.id));
  if (loud.length) throw new Error(`PENDING PAYOUT ${loud.map((p) => p.msg).join("; ")} — cancel with FeeTreasury.cancel(id) if not yours`);
  return pending.length ? `${pending.length} pending, all acknowledged` : `none pending (fund ${usd(total)} USDT)`;
});

for (const n of notices) console.log(`NOTE ${n}`);
// One-shot notices stay in state.pending until a webhook POST succeeds (2xx).
const post = env.ALERT_WEBHOOK_URL
  ? async (text) => (await timed(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: redact(text, SECRETS) }) })).ok
  : null;
const delivered = await flushAlerts(state, problems, notices, post);
if (post && !delivered && (problems.length || state.pending.length)) console.log(`FAIL webhook: alert not delivered (${state.pending.length} notice(s) kept for the next run)`);
saveState(STATE, state);
process.exit(problems.length ? 1 : 0);
