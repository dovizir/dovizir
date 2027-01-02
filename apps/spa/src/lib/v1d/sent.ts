/**
 * What happens after the wallet hands over a transaction's hash. From then on
 * the transaction may be carried out at any moment, however long the network is
 * silent: followSent() waits for that hash, through timeouts and failed reads,
 * until the chain says how it ended. The maintainer app also remembers it
 * (rememberSent), so a reload goes on waiting instead of offering it again.
 */
import type { Hex, PublicClient } from "viem";

export interface Sent {
  hash: Hex;
  /** Unix milliseconds. */
  at: number;
  /** Its sender and number, once a node has told them. */
  from?: Hex;
  nonce?: number;
  /** It was carried out, and is kept for a step that comes after it. */
  done?: boolean;
  /** What that step needs besides the hash (a quote's id). */
  note?: string;
}

export type SentEnd =
  | { end: "done" | "refused"; hash: Hex }
  /** Cancelled in the wallet: something empty took its place. */
  | { end: "cancelled" }
  /** Something else took its place, or no node knows it any more. */
  | { end: "unknown" };

/** One wait; after it the person is told that it takes longer than usual. */
export const LATE_MS = 60_000;
/** A transaction no node has heard of for this long is not coming. */
export const FORGOTTEN_MS = 24 * 3_600_000;

type Chain = Pick<PublicClient, "waitForTransactionReceipt" | "getTransactionReceipt" | "getTransaction" | "getTransactionCount">;

const named = (e: unknown, name: string) => (e as Error | undefined)?.name === name;

export async function followSent(
  chain: Chain,
  sent: Sent,
  on: { late?: () => void; learned?: (s: Sent) => void } = {},
  o: { pause?: (ms: number) => Promise<unknown>; now?: () => number } = {},
): Promise<SentEnd> {
  const pause = o.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  let s = sent;
  let passed = 0;
  const learn = async () => {
    const t = await chain.getTransaction({ hash: s.hash });
    s = { ...s, from: t.from, nonce: t.nonce };
    on.learned?.(s);
  };
  // For whoever remembers it: after a reload the nodes may not have it any more.
  if (on.learned && s.nonce === undefined) void learn().catch(() => {});
  for (;;) {
    let reason: "cancelled" | "replaced" | "repriced" | undefined;
    try {
      const r = await chain.waitForTransactionReceipt({ hash: s.hash, timeout: LATE_MS, onReplaced: (x) => { reason = x.reason; } });
      // Repriced: the same call, for a higher fee.
      if (reason === "cancelled") return { end: "cancelled" };
      if (reason === "replaced") return { end: "unknown" };
      return { end: r.status === "reverted" ? "refused" : "done", hash: r.transactionHash };
    } catch {
      on.late?.();
    }
    // Replaced while nobody was looking: the account's count has passed its number, and it has no receipt.
    try {
      let forgotten = false;
      if (s.nonce === undefined) {
        try {
          await learn();
        } catch (e) {
          forgotten = named(e, "TransactionNotFoundError") && now() - s.at > FORGOTTEN_MS;
        }
      }
      const over = forgotten || (s.nonce !== undefined && (await chain.getTransactionCount({ address: s.from! })) > s.nonce);
      const receipt = over
        ? await chain.getTransactionReceipt({ hash: s.hash }).catch((e) => {
            if (named(e, "TransactionReceiptNotFoundError")) return null;
            throw e;
          })
        : undefined;
      // Twice: nodes behind one address can be a block apart.
      passed = receipt === null ? passed + 1 : 0;
      if (passed >= 2) return { end: "unknown" };
    } catch {
      /* the next round asks again */
    }
    await pause(3_000);
  }
}

// ---------------------------------------------------------------- remembered

/** One action of one account on one chain. */
export const sentKey = (chainId: number, account: string, action: string) => `dovizir.sent.${chainId}.${account}.${action}`.toLowerCase();

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const local = (): Store | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

/** What the browser would not store (private mode, quota): kept until the page is closed. */
const unstored = new Map<string, Sent>();

export function rememberedSent(key: string, store = local()): Sent | null {
  try {
    const s = JSON.parse(store?.getItem(key) ?? "null") as Sent | null;
    if (s && /^0x[0-9a-f]{64}$/i.test(s.hash) && Number.isFinite(s.at)) return s;
  } catch {
    /* as if there were none */
  }
  return unstored.get(key) ?? null;
}

export function rememberSent(key: string, sent: Sent, store = local()): void {
  unstored.delete(key);
  try {
    if (!store) throw new Error("no store");
    store.setItem(key, JSON.stringify(sent));
  } catch {
    unstored.set(key, sent);
  }
}

/** Only that one: another tab may have sent the next already. */
export function forgetSent(key: string, hash: Hex, store = local()): void {
  try {
    if (rememberedSent(key, store)?.hash !== hash) return;
    unstored.delete(key);
    store?.removeItem(key);
  } catch {
    /* as above */
  }
}
