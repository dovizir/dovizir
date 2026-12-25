/**
 * Recovery history (RecoveryModule.RecovererSet). Nothing here ever switches
 * recovery on: that is the member's explicit choice (v1h-recovery-consent).
 * recovererOf == 0 cannot tell "never chose" from "turned off", so the chain's
 * events decide whether to ask: the indexer answers up to a block, the RPC
 * logs cover the rest. When that cannot be established, do not ask.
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

export interface RecoveryTail {
  /** The account's RecovererSet logs, in chain order. */
  sets: { sarraf: string; txHash: string }[];
  /** Tx hashes of the account's MemberLeft logs. */
  leftTxs: string[];
}

/**
 * For the recovery PROMPT: was the account's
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
