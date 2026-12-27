/**
 * A sarraf's tank in DovizirPaymaster: the CELO that pays its members' network
 * fees. The app shows it as money and as "about N payments left".
 */
import { parseAbi } from "viem";

export const tankAbi = parseAbi([
  "function tankOf(address) view returns (uint256)",
  "function lockedOf(address) view returns (uint256)",
  "function spendable(address) view returns (uint256)",
  "function withdrawable(address) view returns (uint256)",
  "function topUpSwap() view returns (address)",
  "function maintainerFund() view returns (uint256)",
  "function withdraw(address to, uint256 amount)",
  "function depositFor(address sarraf) payable",
]);

/** DovizirTankSwap (and the test chains' mock): the parts the app uses. */
export const tankSwapAbi = parseAbi([
  "function quoteUsdtToCelo(uint256) view returns (uint256)",
  "function quoteCeloToUsdt(uint256) view returns (uint256)",
  "function sellCelo(uint256 minOut, address to) returns (uint256)",
]);

/** Gas one member payment is charged (EntryPoint actualGasUsed, rounded up;
 *  measured on a Celo fork: ops/prod/measure-gas-fork.sh). */
export const PAYMENT_GAS = 300_000n;
/** Gas a payment RESERVES before it runs: (call + 3 x verification + pre-
 *  verification) of the app's own padded estimate, at its fee ceiling. */
export const PAYMENT_RESERVE_GAS = 1_300_000n;
/** Below this many payments the desk is warned. */
export const LOW_TANK_PAYMENTS = 50;
/** The share of the pool's spot price a swap must at least give (2% slippage). */
export const SWAP_MIN_BPS = 9_800n;

export const minimumOut = (quote: bigint) => (quote * SWAP_MIN_BPS) / 10_000n;

/**
 * The part of a tank that "take it all back" is sure to sell: all of it but the
 * most the withdrawing op itself can reserve (the paymaster's maxCostPerOp).
 * The sale's minimum is set on this, so it cannot be sandwiched for more than
 * the usual slippage; a balance too small to spare that gets half.
 */
export const surelySold = (balance: bigint, maxCostPerOp: bigint) =>
  balance > 2n * maxCostPerOp ? balance - maxCostPerOp : balance / 2n;

/**
 * About how many payments the tank still pays for: at `baseFee` the sender
 * reserves at most twice that fee per gas and is charged about once.
 */
export function paymentsLeft(tank: bigint, baseFee: bigint): number {
  const tip = 1_000_000n; // the app's 0.001 gwei
  const reserve = PAYMENT_RESERVE_GAS * (2n * baseFee + tip);
  if (tank < reserve) return 0;
  const n = (tank - reserve) / (PAYMENT_GAS * (baseFee + tip)) + 1n;
  return n > 1_000_000n ? 1_000_000 : Number(n);
}

export type TankLevel = "empty" | "low" | "ok";

export function tankLevel(payments: number): TankLevel {
  if (payments === 0) return "empty";
  return payments < LOW_TANK_PAYMENTS ? "low" : "ok";
}
