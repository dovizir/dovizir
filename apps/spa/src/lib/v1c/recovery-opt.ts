/**
 * The automatic recovery opt-in (RecoveryModule.setRecoverer).
 *
 * The app opts a NEW member in by itself: the first sponsored write after the
 * desk approves them batches setRecoverer(<the sarraf of their invite link>).
 * Once the account has ever set or cleared a recoverer (on any device), the
 * choice is the member's alone (the /security switch). recovererOf == 0 cannot
 * tell "never chose" from "turned off", so the chain's events decide: the
 * indexer answers up to a block, the RPC logs cover the rest. When that cannot
 * be established, no auto opt-in.
 */

/** Widest block range read from the RPC (public RPCs cap eth_getLogs). */
export const MAX_TAIL_BLOCKS = 2_000n;

export interface RecoveryHistoryDeps {
  /** RecoveryModule address. */
  module: string;
  /** GET /recovery/history/:account */
  indexed: () => Promise<{ module: string; known: boolean; ever: boolean; completeTo: string }>;
  head: () => Promise<bigint>;
  /** Number of RecovererSet logs of the account in [from, to]. */
  logs: (from: bigint, to: bigint) => Promise<number>;
}

/** true: has set/cleared before. false: definitely never. null: unknown. */
export async function everSetRecoverer(d: RecoveryHistoryDeps): Promise<boolean | null> {
  try {
    const h = await d.indexed();
    if (h.module.toLowerCase() !== d.module.toLowerCase()) return null;
    if (h.ever === true) return true;
    if (h.known !== true || h.ever !== false) return null;
    const head = await d.head();
    const from = BigInt(h.completeTo) + 1n;
    if (from > head) return false;
    if (head - from >= MAX_TAIL_BLOCKS) return null; // indexer too far behind
    return (await d.logs(from, head)) > 0;
  } catch {
    return null;
  }
}

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Should the next write batch an automatic setRecoverer(chosen)?
 *   chosen   the sarraf of the invite link (null: none, never auto-choose, F4)
 *   sponsor  MemberRegistry.sarrafOf(account)
 *   current  RecoveryModule.recovererOf(account)
 *   history  everSetRecoverer(), read only when everything else says yes
 * "done": the choice exists (cache it); "set": batch it; "skip": leave it.
 */
export async function autoRecovererDecision(i: {
  chosen: string | null;
  sponsor: string;
  current: string;
  history: () => Promise<boolean | null>;
}): Promise<"done" | "set" | "skip"> {
  if (i.current !== ZERO) return "done";
  if (!i.chosen || i.sponsor.toLowerCase() !== i.chosen.toLowerCase()) return "skip";
  const ever = await i.history();
  if (ever === null) return "skip";
  return ever ? "done" : "set";
}

export interface RecoveryTail {
  /** The account's RecovererSet logs, in chain order. */
  sets: { sarraf: string; txHash: string }[];
  /** Tx hashes of the account's MemberLeft logs. */
  leftTxs: string[];
}

/**
 * For the recovery PROMPT (never for an automatic opt-in): was the account's
 * recoverer last cleared by leaving a sarraf, not by the member's own "off"?
 * Returns that tx hash, else null (turned off, never set, on, or unknown: an
 * opt-out is never nagged, so any doubt means no prompt).
 */
export async function clearedByLeaving(d: {
  module: string;
  indexed: () => Promise<{ module: string; known: boolean; clearedByLeave?: string | null; completeTo: string }>;
  head: () => Promise<bigint>;
  tail: (from: bigint, to: bigint) => Promise<RecoveryTail>;
}): Promise<string | null> {
  try {
    const h = await d.indexed();
    if (h.module.toLowerCase() !== d.module.toLowerCase() || h.known !== true) return null;
    const head = await d.head();
    const from = BigInt(h.completeTo) + 1n;
    if (from <= head) {
      if (head - from >= MAX_TAIL_BLOCKS) return null;
      const t = await d.tail(from, head);
      const last = t.sets.at(-1);
      // A change newer than the index decides.
      if (last) return last.sarraf === ZERO && t.leftTxs.includes(last.txHash) ? last.txHash : null;
    }
    return h.clearedByLeave ?? null;
  } catch {
    return null;
  }
}
