// health-lib.mjs: the pure parts of health.mjs (state file, one-shot event
// notices, burn rate), split out so `node --test ops/prod/health.test.mjs`
// covers them without a chain.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export const DAY = 86_400;

/**
 * Fresh state. `cursor` = last block scanned for events; `seen` = alerted keys;
 * `pending` = one-shot notices not yet delivered (webhook down), re-sent next run.
 */
// `exec` = { block, nonce } of the bundler executor at the last run; `bundles`
// = its tx records of the last REVERT_WINDOW blocks; `execBalance` = its
// balance samples (7 days).
export const emptyState = () => ({ v: 1, cursor: null, seen: {}, gas: [], pending: [], exec: null, bundles: [], execBalance: [], lowBacking: {} });

export function loadState(path) {
  if (!existsSync(path)) return emptyState();
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    return {
      ...emptyState(), ...s, seen: s.seen ?? {}, gas: Array.isArray(s.gas) ? s.gas : [],
      pending: Array.isArray(s.pending) ? s.pending.filter((x) => typeof x === "string") : [],
      exec: s.exec && /^\d+$/.test(String(s.exec.block)) && /^\d+$/.test(String(s.exec.nonce)) ? s.exec : null,
      bundles: Array.isArray(s.bundles) ? s.bundles : [],
      execBalance: Array.isArray(s.execBalance) ? s.execBalance : [],
      lowBacking: s.lowBacking && typeof s.lowBacking === "object" ? s.lowBacking : {},
    };
  } catch {
    return emptyState(); // a torn file must not stop monitoring
  }
}

/**
 * Strip secrets from text that goes to logs or the webhook. viem errors embed
 * the full transport URL ("URL: https://<rpc>/<api key>"), and paid RPC keys
 * live in the URL path, query or userinfo, so every URL is cut to scheme://host
 * and every literal secret (RPC_URL, ALERT_WEBHOOK_URL) is blanked first.
 */
export function redact(text, secrets = []) {
  let out = String(text);
  for (const x of secrets) if (x && x.length >= 8) out = out.split(x).join("<redacted>");
  return out.replace(/\b(https?|wss?):\/\/([^\s/"'?#]+)[^\s"']*/gi, (_, p, host) => `${p}://${host.replace(/^.*@/, "")}/…`);
}

/**
 * Send this run's alert: level problems (repeated every run while failing) plus
 * one-shot notices, including any a previous run could not deliver. `post`
 * resolves true on a 2xx. A notice is dropped from `state.pending` only after a
 * successful post, so a webhook outage never loses a "new recovery" alert.
 * Without a webhook (`post` null) notices are only logged, as before.
 */
export async function flushAlerts(state, problems, notices, post) {
  const pending = [...(state.pending ?? []), ...notices];
  const lines = [...problems, ...pending];
  if (!lines.length || !post) {
    state.pending = [];
    return lines.length === 0;
  }
  let ok = false;
  try {
    ok = (await post(`Dovizir health: ${lines.join(" | ")}`)) === true;
  } catch {
    ok = false;
  }
  state.pending = ok ? [] : pending.slice(-200);
  return ok;
}

/** Atomic write (tmp + rename): a crash mid-write never loses the alerted set. */
export function saveState(path, s) {
  writeFileSync(`${path}.tmp`, JSON.stringify(s));
  renameSync(`${path}.tmp`, path);
}

const short = (a) => (a ? `${a.slice(0, 8)}…${a.slice(-4)}` : "?");
const when = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");

/**
 * Decoded logs (viem parseEventLogs shape: {eventName, args, transactionHash,
 * logIndex}) → one-shot notices. Each notice has a stable key; a key already
 * in state.seen is skipped, so a re-scanned block (reorg margin) or a restart
 * never alerts twice. Mutates and returns `state.seen`.
 */
export function eventNotices(logs, state, { fmtUsdt = (v) => String(v) } = {}) {
  const out = [];
  // A recovery / payout already closed later in the same scan (first run, or
  // a long outage) is history, not news.
  const closedAfter = new Map();
  logs.forEach((l, i) => {
    const a = l.args ?? {};
    if (l.eventName === "RecoveryCancelled" || l.eventName === "RecoveryExecuted") closedAfter.set(`r:${String(a.account).toLowerCase()}`, i);
    if (l.eventName === "DovizirRecoveryCancelled" || l.eventName === "RecoveryExecuted") closedAfter.set(`d:${String(a.account).toLowerCase()}`, i);
    if (l.eventName === "PayoutCancelled" || l.eventName === "PayoutExecuted") closedAfter.set(`p:${a.id}`, i);
  });
  const closed = (k, i) => (closedAfter.get(k) ?? -1) > i;
  const once = (key, text) => {
    if (state.seen[key]) return;
    state.seen[key] = Math.floor(Date.now() / 1000);
    out.push(text);
  };
  logs.forEach((l, i) => {
    const a = l.args ?? {};
    switch (l.eventName) {
      case "RecoveryInitiated":
        if (closed(`r:${String(a.account).toLowerCase()}`, i)) break;
        once(`recovery:${String(a.account).toLowerCase()}:${l.transactionHash}`,
          `NEW RECOVERY on ${a.account} by sarraf ${short(a.sarraf)}, executable ${when(a.readyAt)} (72h veto window)`);
        break;
      case "DovizirRecoveryInitiated":
        // Every one is signed by the recovery wallet: an unexpected one means that key is stolen.
        if (closed(`d:${String(a.account).toLowerCase()}`, i)) break;
        once(`dovizir-recovery:${String(a.account).toLowerCase()}:${l.transactionHash}`,
          `NEW DOVIZIR RECOVERY on ${a.account} signed by ${short(a.recoverer)}, executable ${when(a.readyAt)} (7d veto window). Did you sign this?`);
        break;
      case "DovizirRecovererChanged":
        once(`dovizir-key:${l.transactionHash}`, `DOVIZIR RECOVERY KEY CHANGED to ${a.recoverer}`);
        break;
      case "PayoutProposed":
        if (closed(`p:${a.id}`, i)) break;
        once(`payout:${a.id}`,
          `FeeTreasury payout #${a.id} scheduled: ${fmtUsdt(a.amount)} USDT to ${a.to}, executable ${when(a.readyAt)}${a.reason ? ` (${a.reason})` : ""}`);
        break;
      case "IssuanceFeeRaiseScheduled":
        once(`charge:${l.transactionHash}`, `DEPOSIT CHARGE RAISE announced: ${a.bps} bps from ${when(a.effectiveAt)}`);
        break;
      case "ClaimFiled":
        once(`claim:${a.id}`,
          `CostTreasury cost claim #${a.id}: ${fmtUsdt(a.amount)} USDT, vote ends ${when(a.endsAt)}, document ${a.link}`);
        break;
      case "ClaimPaid":
        once(`costs:${l.transactionHash}:${l.logIndex ?? 0}`,
          `CostTreasury paid ${fmtUsdt(a.amount)} USDT of claim #${a.id} to ${a.to}`);
        break;
      case "CharityListProposed":
        once(`charities:${l.transactionHash}`, `CHARITY LIST CHANGE announced: ${a.wallets.length} entries from ${when(a.effectiveAt)}`);
        break;
      case "SwapProposed":
        once(`cost-swap:${l.transactionHash}`, `CostTreasury SWAP CHANGE announced: ${a.swap} from ${when(a.effectiveAt)}`);
        break;
      case "Paused":
        once(`pause:${a.until}`, `PAUSE ACTIVATED until ${when(a.until)}`);
        break;
    }
  });
  return out;
}

/**
 * Certified desks whose backing is below the exit line → one-shot notices.
 * `desks` = [{ address, certified, twab, threshold }], read from the chain:
 * `threshold` is SarrafRegistry.exitThreshold() (90% of the minimum
 * certified desks are held to), the rule evaluateFor applies. Only the maintainer can call
 * evaluateFor, so the notice names the runbook. One notice per episode: the key
 * stays in state.lowBacking until the desk recovers or is decertified (a desk
 * not listed keeps its key, so a short indexer gap does not alert twice).
 */
export function backingNotices(desks, state, { fmtUsdt = (v) => String(v) } = {}) {
  const out = [];
  state.lowBacking ??= {};
  for (const d of desks) {
    const key = String(d.address).toLowerCase();
    if (!d.certified || d.twab >= d.threshold) {
      delete state.lowBacking[key];
      continue;
    }
    if (state.lowBacking[key]) continue;
    state.lowBacking[key] = Math.floor(Date.now() / 1000);
    out.push(`LOW BACKING: certified desk ${d.address} averages ${fmtUsdt(d.twab)} USDT, below the exit line ${fmtUsdt(d.threshold)} USDT. ` +
      `Only the maintainer can decertify it (3 evaluateFor calls, 24h apart): see ops/prod/README.md "Decertifying a drained desk"`);
  }
  return out;
}

/** Drop alert keys older than `keepS` (default 30 days) so the file stays small. */
export function pruneSeen(state, now, keepS = 30 * DAY) {
  for (const [k, t] of Object.entries(state.seen)) if (now - t > keepS) delete state.seen[k];
}

/**
 * Rolling sponsored-gas log: append [time, wei-string] per UserOperationEvent,
 * keep 7 days. Burn = the faster of the 7-day average and the last 24h (the
 * same rule the /admin/ops dashboard uses), wei per day as a bigint.
 */
export function addGas(state, entries, now) {
  state.gas.push(...entries.map(([t, w]) => [Number(t), String(w)]));
  state.gas = state.gas.filter(([t]) => t > now - 7 * DAY);
}

export function burnPerDay(gas, now) {
  let d7 = 0n;
  let d1 = 0n;
  for (const [t, w] of gas) {
    if (t <= now - 7 * DAY) continue;
    d7 += BigInt(w);
    if (t > now - DAY) d1 += BigInt(w);
  }
  const avg = d7 / 7n;
  return d1 > avg ? d1 : avg;
}

/** One notice each time a desk's tank drops below `min` (again only after it
 *  was refilled and ran down once more). */
export function tankNotices(desks, state, { min, sym, fmt }) {
  state.emptyTanks ??= {};
  const out = [];
  for (const d of desks) {
    const key = d.address.toLowerCase();
    if (d.tank >= min) delete state.emptyTanks[key];
    else if (!state.emptyTanks[key]) {
      state.emptyTanks[key] = true;
      out.push(`EMPTY TANK: desk ${d.address} holds ${fmt(d.tank)} ${sym} for network fees: its members cannot send until it adds more.`);
    }
  }
  return out;
}

/** Days of burn the deposit covers; Infinity when nothing is burning. */
export function depositDays(deposit, burn) {
  if (burn === 0n) return Infinity;
  return Number((deposit * 100n) / burn) / 100;
}

/** Block ranges [from, to] of at most `size` blocks. */
export function* ranges(from, to, size) {
  for (let s = from; s <= to; s += size) yield [s, s + size - 1n > to ? to : s + size - 1n];
}

// ---- bundler executor: reverted bundles + balance burn ----------------------
// Alto's executor is also its handleOps beneficiary (executor.js), so a bundle
// that lands pays the executor back; a bundle that REVERTS (a same-block
// validation flip: ops/prod/reputation-repro.sh "same-block") costs it the full
// gas, is free for the griefer, and leaves no EntryPoint log at all. Logs alone
// cannot see it, so health.mjs counts the executor's txs (its nonce) against
// its handleOps that emitted BeforeExecution, and only when the two disagree
// reads the blocks to find and price the reverted ones.

export const HANDLE_OPS = "0x1fad948c"; // EntryPoint v0.6 handleOps(UserOperation[],address)
export const HANDLE_AGGREGATED_OPS = "0x4b1d7cf5"; // EntryPoint v0.6 handleAggregatedOps(...)
export const BEFORE_EXECUTION = { type: "event", name: "BeforeExecution", inputs: [] };
const lc = (x) => (typeof x === "string" ? x.toLowerCase() : "");

/** One executor tx + its receipt → "ok" | "reverted" (a failed handleOps) | "other" (any other tx). */
export function classifyExecutorTx(tx, receipt, entryPoint) {
  const sel = lc(tx.input).slice(0, 10);
  const bundle = lc(tx.to) === lc(entryPoint) && (sel === HANDLE_OPS || sel === HANDLE_AGGREGATED_OPS);
  if (!bundle) return "other";
  return receipt.status === "success" || receipt.status === 1 || receipt.status === "0x1" ? "ok" : "reverted";
}

/**
 * The executor's txs in blocks [from, to] (`sent` = its nonce delta over that
 * range) → records [{ b, s, wei }], s "ok" | "reverted" | "other" | "unverified".
 * `client` is a viem public client (a fake in the tests):
 *   1. EntryPoint BeforeExecution logs (one per landed handleOps), in pages of
 *      at most `chunk` blocks (forno refuses ranges over 5,000), → tx.from;
 *   2. only if fewer landed than were sent, the blocks of the range are read
 *      (at most `scanMax` of them; a longer gap, e.g. health down for hours, is
 *      reported as "unverified" instead of being read block by block).
 */
//
// rc3 (#98 finding 6): step 1 used to read every BeforeExecution tx of ANY
// bundler one by one, so anyone's empty handleOps([]) inflated the work. Now:
//   - only NON-EMPTY bundles are candidates (BeforeExecution AND at least one
//     UserOperationEvent in the same tx, from the same getLogs call): an empty
//     handleOps costs its sender gas and us nothing;
//   - lookups run `lookupConcurrency` at a time, stop as soon as the executor's
//     nonce delta is explained, and stop after `lookupMax` per run; whatever
//     is still unexplained falls through to step 2, which reads only the
//     executor's own txs (by `from`) and is itself bounded by scanMax.
export const USER_OPERATION_EVENT = {
  type: "event", name: "UserOperationEvent", inputs: [
    { name: "userOpHash", type: "bytes32", indexed: true }, { name: "sender", type: "address", indexed: true },
    { name: "paymaster", type: "address", indexed: true }, { name: "nonce", type: "uint256", indexed: false },
    { name: "success", type: "bool", indexed: false }, { name: "actualGasCost", type: "uint256", indexed: false },
    { name: "actualGasUsed", type: "uint256", indexed: false },
  ],
};

/** EntryPoint logs → tx hashes of non-empty bundles (a BeforeExecution plus at least one UserOperationEvent). */
export function nonEmptyBundles(logs) {
  const before = new Set();
  const withOps = new Set();
  for (const l of logs) {
    const h = lc(l.transactionHash);
    if (l.eventName === "BeforeExecution") before.add(h);
    else if (l.eventName === "UserOperationEvent") withOps.add(h);
  }
  return [...before].filter((h) => withOps.has(h));
}

export async function scanExecutorTxs(client, {
  executor, entryPoint, from, to, sent, chunk = 5000n, scanMax = 1200n, concurrency = 20, lookupConcurrency = 8, lookupMax = 200,
}) {
  const ex = lc(executor);
  const out = [];
  if (sent <= 0n || from > to) return out;
  const landed = new Set();
  let lookups = 0;
  pages: for (const [a, b] of ranges(from, to, chunk)) {
    const logs = await client.getLogs({ address: entryPoint, events: [BEFORE_EXECUTION, USER_OPERATION_EVENT], fromBlock: a, toBlock: b });
    const cands = nonEmptyBundles(logs);
    for (let i = 0; i < cands.length; i += lookupConcurrency) {
      if (BigInt(landed.size) >= sent || lookups >= lookupMax) break pages;
      const batch = cands.slice(i, Math.min(i + lookupConcurrency, i + lookupMax - lookups));
      lookups += batch.length;
      const txs = await Promise.all(batch.map((hash) => client.getTransaction({ hash })));
      for (const tx of txs) {
        if (lc(tx.from) !== ex) continue;
        landed.add(lc(tx.hash));
        out.push({ b: Number(tx.blockNumber), s: "ok", wei: "0" });
      }
    }
  }
  let left = sent - BigInt(landed.size);
  if (left <= 0n) return out;
  if (to - from + 1n > scanMax) {
    for (let i = 0n; i < left; i++) out.push({ b: Number(to), s: "unverified", wei: "0" });
    return out;
  }
  const blocks = [];
  for (let n = from; n <= to; n++) blocks.push(n);
  for (let i = 0; i < blocks.length && left > 0n; i += concurrency) {
    const got = await Promise.all(blocks.slice(i, i + concurrency).map((n) => client.getBlock({ blockNumber: n, includeTransactions: true })));
    for (const blk of got) {
      for (const tx of blk.transactions) {
        if (lc(tx.from) !== ex || landed.has(lc(tx.hash))) continue;
        const rc = await client.getTransactionReceipt({ hash: tx.hash });
        const s = classifyExecutorTx(tx, rc, entryPoint);
        const wei = BigInt(rc.gasUsed ?? 0n) * BigInt(rc.effectiveGasPrice ?? tx.gasPrice ?? 0n);
        // h + t (block time, s): bundler-guard's breaker reads reverted records from this state file.
        out.push({ b: Number(blk.number), s, wei: s === "reverted" ? wei.toString() : "0",
          ...(s === "reverted" ? { h: lc(tx.hash), t: Number(blk.timestamp ?? 0) } : {}) });
        left--;
      }
    }
  }
  return out;
}

/** Keep the executor tx records of the last `window` blocks (state.bundles). */
export function noteBundles(state, records, head, window) {
  const keep = Number(head) - Number(window);
  state.bundles = [...(Array.isArray(state.bundles) ? state.bundles : []), ...records].filter((r) => r.b > keep);
}

/** Counts over the last `window` blocks: landed, reverted (+ the gas they burnt), other, unverified. */
export function bundleSummary(state, head, window) {
  const keep = Number(head) - Number(window);
  const s = { ok: 0, reverted: 0, unverified: 0, other: 0, wastedWei: 0n };
  for (const r of state.bundles ?? []) {
    if (r.b <= keep || !(r.s in s)) continue;
    s[r.s]++;
    if (r.s === "reverted") s.wastedWei += BigInt(r.wei ?? 0);
  }
  return s;
}

/**
 * Executor balance samples [time, wei-string], kept 7 days (state.execBalance).
 * Burn counts only the DROPS between consecutive samples (a top-up or Alto's
 * utility refill is not negative burn), with burnPerDay's rule: the faster of
 * the 7-day average and the last 24h, wei per day.
 */
export function sampleBalance(state, now, wei) {
  const s = Array.isArray(state.execBalance) ? state.execBalance : [];
  s.push([Number(now), String(wei)]);
  state.execBalance = s.filter(([t]) => t > now - 7 * DAY);
}

/**
 * Fast burn (rc3): the executor balance DROPS (wei) between samples whose later
 * sample is within the last `windowS` seconds. Refills are ignored, as in
 * balanceBurnPerDay. With 5-minute samples a 1h window sees ~12 of them, so
 * this fires within one cron run of the threshold being crossed, instead of
 * after ~25% of the balance is gone in 24h (the days-of-burn rule).
 */
export function balanceDropWithin(samples, now, windowS) {
  let d = 0n;
  for (let i = 1; i < samples.length; i++) {
    const [, w0] = samples[i - 1];
    const [t, w] = samples[i];
    if (t <= now - windowS) continue;
    const drop = BigInt(w0) - BigInt(w);
    if (drop > 0n) d += drop;
  }
  return d;
}

export function balanceBurnPerDay(samples, now) {
  let d7 = 0n;
  let d1 = 0n;
  for (let i = 1; i < samples.length; i++) {
    const [t0, w0] = samples[i - 1];
    const [, w] = samples[i];
    if (t0 <= now - 7 * DAY) continue;
    const drop = BigInt(w0) - BigInt(w);
    if (drop <= 0n) continue;
    d7 += drop;
    if (t0 > now - DAY) d1 += drop;
  }
  const avg = d7 / 7n;
  return d1 > avg ? d1 : avg;
}
