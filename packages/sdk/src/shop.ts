// Online shopping escrow (ShopEscrow.sol): status codes, the contract's
// windows, and the hash that ties an off-chain text to an on-chain step.
import { encodeAbiParameters, keccak256, stringToBytes, type Hex } from "viem";

/** Mirrors ShopEscrow.Status. */
export const SHOP_STATUS = [
  "none", "paid", "accepted", "shipped", "delivered", "problem", "answered", "disputed", "decided", "appealed", "closed",
] as const;
export type ShopStatus = (typeof SHOP_STATUS)[number];

const DAY = 86_400;
/** Seconds; the same constants as the contract. */
export const SHOP_WINDOWS = {
  accept: DAY,
  maxShipDays: 7,
  release: 7 * DAY,
  delivery: 30 * DAY,
  answer: 3 * DAY,
  reply: 7 * DAY,
  sarraf: 7 * DAY,
  appeal: 3 * DAY,
  maintainer: 30 * DAY,
} as const;

/** ShopEscrow.dueAt: when silence may be applied (0 = nothing pending). */
export function shopDueAt(status: ShopStatus, since: number, shipDays: number): number {
  const w = SHOP_WINDOWS;
  const window: Partial<Record<ShopStatus, number>> = {
    paid: w.accept,
    accepted: shipDays * DAY,
    shipped: w.delivery,
    delivered: w.release,
    problem: w.answer + w.reply,
    answered: w.reply,
    disputed: w.sarraf + w.maintainer,
    decided: w.appeal,
    appealed: w.maintainer,
  };
  const d = window[status];
  return d === undefined ? 0 : since + d;
}

/** The only trace of a text on chain. The salt stops guessing short texts. */
export const shopNoteHash = (salt: string, text: string): Hex => keccak256(stringToBytes(JSON.stringify([salt, text])));

/** `data` of the payment: safeTransferFrom(buyer, escrow, tranche, amount, data). */
export const shopOrderData = (shop: Hex, detailsHash: Hex, shipDays: number): Hex =>
  encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "uint8" }], [shop, detailsHash, shipDays]);
