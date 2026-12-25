// bundler-book.mjs: bundler-guard's memory (rc3). What the guard learns about
// the ops it forwarded, and the three rules built on it:
//
//   1. per-sender PENALTY. When Alto reports one of our ops as "failed" (its
//      bundle reverted on-chain and Alto's re-check of the bundle, run on the
//      state after the revert, drops this op: bundleManager.processRevertedBundle)
//      or "rejected" (dropped by the bundle simulation before any tx), the op is
//      re-validated ONCE with EntryPoint.simulateValidation on the current state.
//      The sender is penalised only when that pins the failure on the SENDER's
//      own validation: FailedOp "AA2x" (nonce used, prefund gone, account
//      validation reverts) or a signature that no longer verifies (sigFailed).
//      Everything else is not attributable and is never penalised:
//        - AA10/AA1x: anyone can deploy a counterfactual account first;
//        - AA3x: DovizirPaymaster's verdict (member removed by a sarraf, the
//          sarraf's daily budget, a low deposit): not the sender's doing;
//        - the op validates again (an Alto fault, executor out of gas, shutdown,
//          max resubmits, or a flip that was undone): nothing to blame;
//        - an RPC error during the check.
//      Innocent ops in a reverted bundle are re-submitted by Alto (status goes
//      back to queued/submitted, then included), so a bystander is never
//      looked at. The penalty refuses the sender's sends for an escalating
//      period (BUNDLER_PENALTY_LADDER_MIN, default 10,60,1440 minutes; strikes
//      are remembered 7 days; several failures within a minute count once).
//   2. per-sender IN-FLIGHT cap (BUNDLER_MAX_INFLIGHT_PER_SENDER, default 4):
//      ops forwarded and not yet included / dropped.
//   3. the executor CIRCUIT BREAKER: >= BUNDLER_BREAKER_REVERTS (5) reverted
//      bundles in BUNDLER_BREAKER_WINDOW_MIN (30) minutes. Reverts are counted
//      from (a) our own "failed" ops' bundle tx, confirmed reverted by its
//      receipt (one read per distinct tx), and (b) health.mjs's state file
//      (HEALTH_STATE), which already reads the executor's own txs every 5 min.
//      While open, only ops sponsored by DovizirPaymaster (members: the
//      paymaster gates who they are) and ops from senders with an included op
//      in the last 7 days are admitted; first-time self-paid strangers wait.
//
// Cost: polling Alto's status (pimlico_getUserOperationStatus) is in-memory in
// Alto (statusManager) and free; the paid RPC is read only per FAILED op (one
// eth_call, bounded by BUNDLER_ATTRIBUTION_PER_MIN) and per distinct failed
// bundle tx (one receipt). Every one of those follows a flip, i.e. a tx the
// flipper paid for, or a bundle that cost us far more than a read.
//
// State: one JSON file (GUARD_STATE, mode 0600, tmp + rename), so a restart
// keeps the penalties, the strike history, the known-good senders, the revert
// log and the ops still in flight.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { decodeErrorResult, encodeFunctionData, parseAbi } = require("viem");

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
const lower = (x) => (typeof x === "string" ? x.toLowerCase() : "");

export const EP_ABI = parseAbi([
  "struct UserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; uint256 callGasLimit; uint256 verificationGasLimit; uint256 preVerificationGas; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; bytes paymasterAndData; bytes signature; }",
  "struct ReturnInfo { uint256 preOpGas; uint256 prefund; bool sigFailed; uint48 validAfter; uint48 validUntil; bytes paymasterContext; }",
  "struct StakeInfo { uint256 stake; uint256 unstakeDelaySec; }",
  "function simulateValidation(UserOperation userOp)",
  "error FailedOp(uint256 opIndex, string reason)",
  "error ValidationResult(ReturnInfo returnInfo, StakeInfo senderInfo, StakeInfo factoryInfo, StakeInfo paymasterInfo)",
]);

export const DEFAULTS = {
  maxInflight: 4,
  ladderMin: [10, 60, 1440],
  strikeMemory: 7 * DAY,
  strikeMerge: MIN, // failures of one sender within a minute are one strike
  breakerReverts: 5,
  breakerWindow: 30 * MIN,
  goodMemory: 7 * DAY,
  trackTimeout: 30 * MIN, // a tracked op that never settles is forgotten (no penalty)
  notFoundTimeout: 2 * MIN, // Alto restarted / op replaced: forgotten
  attributionPerMin: 60,
  maxTracked: 5000,
  maxSenders: 50_000,
};

/** "10,60,1440" → [10, 60, 1440]; anything malformed → the default. */
export function parseLadder(s) {
  const v = String(s ?? "").split(",").map((x) => Number(x.trim()));
  return v.length && v.every((x) => Number.isFinite(x) && x > 0) ? v : DEFAULTS.ladderMin;
}

/**
 * The verdict of EntryPoint.simulateValidation (its revert data, a hex string)
 * → { blame: true|false, why }. Only the sender's own validation is blamed.
 */
export function attributeRevert(data) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{8}/.test(data)) return { blame: false, why: "no revert data" };
  let e;
  try { e = decodeErrorResult({ abi: EP_ABI, data }); } catch { return { blame: false, why: "unknown revert" }; }
  if (e.errorName === "FailedOp") {
    const reason = String(e.args[1]);
    return /^AA2\d\b/.test(reason) ? { blame: true, why: reason } : { blame: false, why: reason };
  }
  if (e.errorName === "ValidationResult") {
    // DovizirPaymaster never signals sigFailed (it returns time ranges or
    // reverts), so a failed signature here is the account's.
    return e.args[0].sigFailed ? { blame: true, why: "AA24 signature error" } : { blame: false, why: "validates now" };
  }
  return { blame: false, why: e.errorName };
}

/** JSON-RPC error → its revert data (providers nest it differently). */
export function revertData(error) {
  const d = error?.data;
  if (typeof d === "string") return d;
  if (d && typeof d === "object") return typeof d.data === "string" ? d.data : typeof d.result === "string" ? d.result : null;
  return null;
}

/** The guard's state: penalties, known-good senders, the revert log, ops in flight. */
export function emptyBook() {
  return { v: 1, senders: {}, good: {}, reverts: [], tracked: {}, checkedTx: {} };
}

export function loadBook(path) {
  if (!path || !existsSync(path)) return emptyBook();
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});
    return { ...emptyBook(), senders: obj(s.senders), good: obj(s.good), tracked: obj(s.tracked), checkedTx: obj(s.checkedTx),
      reverts: Array.isArray(s.reverts) ? s.reverts.filter((r) => r && typeof r.h === "string" && Number.isFinite(r.t)) : [] };
  } catch {
    return emptyBook(); // a torn file must not stop the bundler
  }
}

/** Atomic, owner-only write. */
export function saveBook(path, book) {
  if (!path) return;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(book), { mode: 0o600 });
  chmodSync(tmp, 0o600); // writeFileSync's mode only applies when it creates the file
  renameSync(tmp, path);
}

/**
 * health.mjs's state → reverted executor bundles [{h, t(ms)}] (records carry
 * the tx hash and block time since rc3; older records are skipped).
 */
export function healthReverts(path, now = Date.now()) {
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    // Block time is chain time: never later than our clock (a warped fork, a skewed node).
    return (Array.isArray(s.bundles) ? s.bundles : [])
      .filter((r) => r && r.s === "reverted" && typeof r.h === "string" && Number.isFinite(r.t))
      .map((r) => ({ h: lower(r.h), t: Math.min(r.t * 1000, now) }));
  } catch {
    return [];
  }
}

/**
 * The book's rules over a state object. `now` is injectable for the tests.
 * Mutations set `dirty`; the caller persists with saveBook.
 */
export function makeBook({ state = emptyBook(), paymaster, now = () => Date.now(), cfg = {} } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const pm = lower(paymaster);
  const book = {
    state, cfg: c, dirty: false, reserved: new Map(),
    log: cfg.log ?? (() => {}),

    penaltyLeft(sender) {
      const e = state.senders[lower(sender)];
      return e && e.until > now() ? e.until - now() : 0;
    },
    inflight(sender) {
      const s = lower(sender);
      let n = book.reserved.get(s) ?? 0;
      for (const t of Object.values(state.tracked)) if (t.s === s) n++;
      return n;
    },
    breakerOpen() {
      const since = now() - c.breakerWindow;
      return state.reverts.filter((r) => r.t > since).length >= c.breakerReverts;
    },
    isGood(sender) {
      const t = state.good[lower(sender)];
      return Number.isFinite(t) && t > now() - c.goodMemory;
    },

    /** An eth_sendUserOperation's op → null (admit) or the refusal message. No chain reads. */
    admit(op) {
      const s = lower(op?.sender);
      const left = book.penaltyLeft(s);
      if (left) return `this account is paused on this bundler for ${Math.ceil(left / MIN)} more minute(s) after an operation of it failed validation at bundling`;
      if (book.inflight(s) >= c.maxInflight) return `too many pending operations for this account (max ${c.maxInflight}); wait for one to complete`;
      if (book.breakerOpen() && lower(op?.paymasterAndData) !== pm && !book.isGood(s)) {
        return "this bundler is in protective mode (too many failed bundles); only sponsored operations and known accounts are accepted for now";
      }
      return null;
    },
    /** Hold an in-flight slot for each op of an admitted request (re-checks the cap: requests interleave). */
    reserve(ops) {
      const want = new Map();
      for (const op of ops) want.set(lower(op.sender), (want.get(lower(op.sender)) ?? 0) + 1);
      for (const [s, k] of want) if (book.inflight(s) + k > c.maxInflight) return `too many pending operations for this account (max ${c.maxInflight}); wait for one to complete`;
      for (const [s, k] of want) book.reserved.set(s, (book.reserved.get(s) ?? 0) + k);
      return null;
    },
    release(ops) {
      for (const op of ops) {
        const s = lower(op.sender);
        const k = (book.reserved.get(s) ?? 1) - 1;
        if (k > 0) book.reserved.set(s, k); else book.reserved.delete(s);
      }
    },
    /** Alto accepted `op` as `hash`: follow it until it settles. */
    track(hash, op) {
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return;
      const ids = Object.keys(state.tracked);
      if (ids.length >= c.maxTracked) delete state.tracked[ids[0]];
      state.tracked[lower(hash)] = { s: lower(op.sender), sp: lower(op.paymasterAndData) === pm, at: now(), seen: now(), op };
      book.dirty = true;
    },

    included(sender) {
      state.good[lower(sender)] = now();
      book.dirty = true;
    },
    /** One attributed failure of `sender` → its new penalty (ms), escalating with the strikes of the last 7 days. */
    strike(sender, why) {
      const s = lower(sender);
      const t = now();
      const e = state.senders[s] ?? { strikes: [], until: 0 };
      e.strikes = e.strikes.filter((x) => x > t - c.strikeMemory);
      const last = e.strikes.at(-1);
      if (last !== undefined && t - last < c.strikeMerge) return e.until - t; // the same incident
      e.strikes.push(t);
      const mins = c.ladderMin[Math.min(e.strikes.length, c.ladderMin.length) - 1];
      e.until = Math.max(e.until, t + mins * MIN);
      state.senders[s] = e;
      book.dirty = true;
      book.log(`penalty: ${s} paused ${mins} min (strike ${e.strikes.length} in 7 days): ${why}`);
      return e.until - t;
    },
    /** A reverted bundle of ours (tx hash), from either source; deduplicated. */
    noteRevert(h, t = now()) {
      const k = lower(h);
      if (state.reverts.some((r) => r.h === k)) return;
      const was = book.breakerOpen();
      state.reverts.push({ h: k, t });
      book.dirty = true;
      if (!was && book.breakerOpen()) book.log(`BREAKER OPEN: ${c.breakerReverts}+ reverted bundles in ${c.breakerWindow / MIN} min; admitting only sponsored ops and known senders`);
    },
    prune() {
      const t = now();
      state.reverts = state.reverts.filter((r) => r.t > t - Math.max(c.breakerWindow, DAY));
      for (const [s, e] of Object.entries(state.senders)) {
        e.strikes = (e.strikes ?? []).filter((x) => x > t - c.strikeMemory);
        if (!e.strikes.length && !(e.until > t)) delete state.senders[s];
      }
      for (const [s, g] of Object.entries(state.good)) if (!(g > t - c.goodMemory)) delete state.good[s];
      const good = Object.keys(state.good);
      for (const s of good.slice(0, Math.max(0, good.length - c.maxSenders))) delete state.good[s];
      for (const [h, x] of Object.entries(state.checkedTx)) if (!(x > t - DAY)) delete state.checkedTx[h];
    },
  };
  return book;
}

/** Token bucket (attribution reads per minute). */
function bucket(perMin, now) {
  let tokens = perMin, at = now();
  return () => {
    const t = now();
    tokens = Math.min(perMin, tokens + ((t - at) * perMin) / MIN);
    at = t;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

/**
 * One polling pass over the ops in flight.
 *   statuses(hashes) → [{status, transactionHash} | null] from Alto (private port, in-memory)
 *   simulate(op)     → revert data of EntryPoint.simulateValidation(op) (paid RPC; per failed op only)
 *   receipt(hash)    → tx receipt | null (paid RPC; per distinct failed bundle tx only)
 */
export function makeTracker(book, { statuses, simulate, receipt, now = () => Date.now() }) {
  const allow = bucket(book.cfg.attributionPerMin, now);
  async function settleFailure(h, t, st) {
    delete book.state.tracked[h];
    book.dirty = true;
    if (st.status === "failed" && typeof st.transactionHash === "string") {
      const tx = lower(st.transactionHash);
      if (!(tx in book.state.checkedTx)) {
        book.state.checkedTx[tx] = now();
        const rc = await receipt(tx).catch(() => null);
        if (rc && (rc.status === "0x0" || rc.status === 0 || rc.status === "reverted")) book.noteRevert(tx);
      }
    }
    if (!allow()) { book.log(`attribution skipped (rate) for ${t.s}: ${st.status}`); return; }
    let data = null;
    try { data = await simulate(t.op); } catch { data = null; }
    const v = data === null ? { blame: false, why: "check failed" } : attributeRevert(data);
    if (v.blame) book.strike(t.s, `${st.status} op ${h.slice(0, 10)}…: ${v.why}`);
    else book.log(`no penalty for ${t.s} (${st.status} op ${h.slice(0, 10)}…): ${v.why}`);
  }
  return async function pass() {
    const hashes = Object.keys(book.state.tracked);
    if (!hashes.length) { book.prune(); return; }
    const sts = [];
    for (let i = 0; i < hashes.length; i += 20) sts.push(...(await statuses(hashes.slice(i, i + 20))));
    const t0 = now();
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      const t = book.state.tracked[h];
      if (!t) continue;
      const st = sts[i];
      if (st === undefined) { // Alto unreachable: keep waiting, but not forever
        if (t0 - t.at > book.cfg.trackTimeout) { delete book.state.tracked[h]; book.dirty = true; }
        continue;
      }
      const status = st?.status ?? "not_found";
      if (status === "included") { delete book.state.tracked[h]; book.included(t.s); continue; }
      if (status === "failed" || status === "rejected") { await settleFailure(h, t, st); continue; }
      if (status !== "not_found") t.seen = t0;
      if (t0 - t.seen > book.cfg.notFoundTimeout || t0 - t.at > book.cfg.trackTimeout) { delete book.state.tracked[h]; book.dirty = true; }
    }
    book.prune();
  };
}

/** simulateValidation calldata for an op in Alto's JSON form. */
export function simulateCalldata(op) {
  const n = (x) => BigInt(x);
  return encodeFunctionData({ abi: EP_ABI, functionName: "simulateValidation", args: [{
    sender: op.sender, nonce: n(op.nonce), initCode: op.initCode ?? "0x", callData: op.callData, callGasLimit: n(op.callGasLimit),
    verificationGasLimit: n(op.verificationGasLimit), preVerificationGas: n(op.preVerificationGas), maxFeePerGas: n(op.maxFeePerGas),
    maxPriorityFeePerGas: n(op.maxPriorityFeePerGas), paymasterAndData: op.paymasterAndData ?? "0x", signature: op.signature,
  }] });
}
