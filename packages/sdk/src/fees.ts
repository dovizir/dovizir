/** The redeem fee a deployment starts with (0.2%). The rate in force is read
 *  from ReservePool.redeemFeeBps(): it can be lowered at once, or raised with
 *  30 days' notice up to 0.5%. The fee rounds DOWN. */
export const REDEEM_FEE_BPS = 20n;
export const MAX_REDEEM_FEE_BPS = 50n;
export const BPS_DENOMINATOR = 10_000n;

export interface RedeemSplit {
  /** Gross amount burned from the holder's tranche balance. */
  gross: bigint;
  /** The fee, to the CostTreasury (rounds down). */
  fee: bigint;
  /** Net USDT paid out to the holder. */
  net: bigint;
}

/** Mirrors ReservePool.redeem fee math exactly (at 20 bps, 200 -> 199.60 / 0.40). */
export function computeRedeemSplit(gross: bigint, bps: bigint = REDEEM_FEE_BPS): RedeemSplit {
  const fee = (gross * bps) / BPS_DENOMINATOR;
  return { gross, fee, net: gross - fee };
}
