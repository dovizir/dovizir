// health-lib.mjs: the pure parts of health.mjs (state file, one-shot event
// notices, burn rate), split out so `node --test ops/prod/health.test.mjs`
// covers them without a chain.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export const DAY = 86_400;

/** Fresh state. `cursor` = last block scanned for events; `seen` = alerted keys. */
export const emptyState = () => ({ v: 1, cursor: null, seen: {}, gas: [] });

export function loadState(path) {
  if (!existsSync(path)) return emptyState();
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    return { ...emptyState(), ...s, seen: s.seen ?? {}, gas: Array.isArray(s.gas) ? s.gas : [] };
  } catch {
    return emptyState(); // a torn file must not stop monitoring
  }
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
      case "PayoutProposed":
        if (closed(`p:${a.id}`, i)) break;
        once(`payout:${a.id}`,
          `FeeTreasury payout #${a.id} scheduled: ${fmtUsdt(a.amount)} USDT to ${a.to}, executable ${when(a.readyAt)}${a.reason ? ` (${a.reason})` : ""}`);
        break;
      case "Paused":
        once(`pause:${a.until}`, `PAUSE ACTIVATED until ${when(a.until)}`);
        break;
    }
  });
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

/** Days of burn the deposit covers; Infinity when nothing is burning. */
export function depositDays(deposit, burn) {
  if (burn === 0n) return Infinity;
  return Number((deposit * 100n) / burn) / 100;
}

/** Block ranges [from, to] of at most `size` blocks. */
export function* ranges(from, to, size) {
  for (let s = from; s <= to; s += size) yield [s, s + size - 1n > to ? to : s + size - 1n];
}
