/**
 * The deposit charge, mirroring ReservePool and ProtocolGuard: taken from
 * every deposit, rounded UP, out of the USDT paid in (the desk gets hawala for
 * the rest). 0.1% at first, never above 0.3%; a raise applies 30 days after it
 * is announced. Unit-tested in issuance-fee.test.ts.
 */
export const MAX_FEE_BPS = 30n;
/** ProtocolGuard.MAX_REDEEM_FEE_BPS. */
export const MAX_REDEEM_BPS = 50n;
export const FEE_NOTICE_DAYS = 30;
/** CostTreasury.MIN_REFILL: smaller set-aside amounts wait. */
export const MIN_REFILL = 500_000n;

export function issuanceFee(amount: bigint, bps: bigint): bigint {
  return amount > 0n ? (amount * bps + 9_999n) / 10_000n : 0n;
}

/** What a deposit of `amount` USDT takes as charge and mints as hawala. */
export function depositQuote(amount: bigint, bps: bigint): { fee: bigint; minted: bigint } {
  const fee = issuanceFee(amount, bps);
  return { fee, minted: amount > fee ? amount - fee : 0n };
}

/** 10n bps -> "0.1". */
export const bpsPercent = (bps: bigint | number): string => (Number(bps) / 100).toString();

/** An announced raise that does not apply yet, else null. */
export function pendingRaise(bps: bigint, at: number, now: number): { bps: bigint; at: number } | null {
  return at > now ? { bps, at } : null;
}
