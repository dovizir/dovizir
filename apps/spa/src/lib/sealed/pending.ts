/**
 * Sealed payments on their way, kept on this phone so that the money can be
 * taken back even if our server never answers again. What happened to one is
 * read from the contract, not from the server.
 */
import { SEAL_DELIVERED, SEAL_RETURNED } from "@dovizir/sdk";
import { rememberPaid } from "@/lib/v1h/recipient";

export interface SealedItem {
  seal: `0x${string}`;
  id: string;
  amount: string;
  /** For the "paid before?" checks, recorded once it has arrived. */
  ref: string;
  handle: string;
  /** Unix seconds on this phone. */
  at: number;
}

export type SealedStatus =
  /** The contract has not seen it (yet). */
  | { kind: "sending" }
  | { kind: "waiting"; refundAt: number }
  /** Nobody opened it in time: the payer may take it back. */
  | { kind: "due" }
  | { kind: "delivered" }
  | { kind: "returned" };

/** `state`: SealedPay.stateOf; `now`: unix seconds. */
export function sealedStatus(state: bigint, now: number): SealedStatus {
  if (state === 0n) return { kind: "sending" };
  if (state === SEAL_DELIVERED) return { kind: "delivered" };
  if (state === SEAL_RETURNED) return { kind: "returned" };
  return BigInt(now) >= state ? { kind: "due" } : { kind: "waiting", refundAt: Number(state) };
}

/** A payment the contract never saw is forgotten after this long. */
export const NEVER_SENT_S = 3600;

const key = (me: string) => `dovizir.sealed.${me.toLowerCase()}`;

export function loadSealed(me: string): SealedItem[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(me)) ?? "[]") as SealedItem[];
    return Array.isArray(v) ? v.filter((p) => /^0x[0-9a-f]{64}$/i.test(p?.seal) && /^\d+$/.test(p?.id) && /^\d+$/.test(p?.amount)) : [];
  } catch {
    return [];
  }
}

function save(me: string, items: SealedItem[]) {
  try {
    localStorage.setItem(key(me), JSON.stringify(items));
  } catch {
    /* private mode: the server still opens it; only taking it back by hand is lost */
  }
}

export const addSealed = (me: string, p: SealedItem) => save(me, [p, ...loadSealed(me).filter((x) => x.seal !== p.seal)]);
export const dropSealed = (me: string, seal: string) => save(me, loadSealed(me).filter((x) => x.seal !== seal));

/** Files what became of a payment; true = nothing is left to show or do. */
export function settleSealed(me: string, p: SealedItem, s: SealedStatus, now: number): boolean {
  if (s.kind === "delivered") {
    rememberPaid(me, { ref: p.ref, handle: p.handle });
    dropSealed(me, p.seal);
    return true;
  }
  if (s.kind === "sending" && now - p.at > NEVER_SENT_S) {
    dropSealed(me, p.seal);
    return true;
  }
  return false;
}
