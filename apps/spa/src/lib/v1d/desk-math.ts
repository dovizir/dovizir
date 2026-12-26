/**
 * Pure desk arithmetic and input parsing — no React, no chain. Unit-tested in
 * desk-math.test.ts.
 *
 * Fee semantics mirror ReservePool.redeem exactly:
 *   fee = amount * 90 / 10_000   (rounds DOWN, frozen)
 *   net = amount - fee           (USDT paid to the redeemer)
 * The fee goes to the InsuranceFund, which books it 50/50:
 *   maintenance = fee / 2 (down), overseeing = fee - maintenance.
 */
import { isValidHandle, PAY_TOKEN_RE, SARRAF_SLUG_RE } from "@dovizir/sdk";

export const FEE_BPS = 90n;
export const BPS_DENOMINATOR = 10_000n;

export type FeeQuote = { amount: bigint; fee: bigint; net: bigint; maintenance: bigint; overseeing: bigint };

export function redeemQuote(amount: bigint): FeeQuote {
  const a = amount > 0n ? amount : 0n;
  const fee = (a * FEE_BPS) / BPS_DENOMINATOR;
  const maintenance = fee / 2n;
  return { amount: a, fee, net: a - fee, maintenance, overseeing: fee - maintenance };
}

/**
 * Mirrors ReservePool.withdrawExcess: the same 90 bps as a redeem, rounded UP
 * (fee = ceil(amount * 90 / 10_000)), so it is never cheaper than
 * self-issue-and-redeem and dust always pays at least one unit.
 */
export function withdrawExcessQuote(amount: bigint): FeeQuote {
  const a = amount > 0n ? amount : 0n;
  const fee = (a * FEE_BPS + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
  const maintenance = fee / 2n;
  return { amount: a, fee, net: a - fee, maintenance, overseeing: fee - maintenance };
}

/** "12.5" -> 12_500_000n (6 decimals). Anything malformed or > 6 dp -> 0n. */
export function parseUsdt(input: string): bigint {
  const s = input.trim();
  if (!/^\d+(\.\d{0,6})?$/.test(s)) return 0n;
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 1_000_000n + BigInt((frac + "000000").slice(0, 6));
}

/** 12_500_000n -> "12.5" (exact, no float). */
export function formatUsdt(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toString()}${frac ? "." + frac : ""}`;
}

/** 10_000_000_500_000n -> "10,000,000.5" (formatUsdt with thousands separators). */
export function groupUsdt(v: bigint): string {
  const [whole, frac] = formatUsdt(v).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
}

export type AccountInput =
  | { kind: "empty" }
  | { kind: "address"; address: `0x${string}` }
  | { kind: "handle"; handle: string }
  /** A ~token, phone or email: the indexer resolves it. */
  | { kind: "query"; q: string }
  | { kind: "invalid" };

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * What did the desk type or scan to name a customer? Accepts:
 *   0x-address · @handle · bare handle · a pay link (…/pay?to=…) ·
 *   a JSON/QR payload with `account`/`address` · any text containing one address.
 * Handles are lower-cased and must be valid (SDK isValidHandle). A short-lived
 *   ~token, a phone number, an email and a sarraf slug are passed on as they are.
 */
export function parseAccountInput(raw: string): AccountInput {
  let s = raw.trim();
  if (!s) return { kind: "empty" };
  // Pay link → its `to`.
  if (/^https?:\/\//i.test(s) || s.startsWith("/pay")) {
    try {
      const to = new URL(s, "https://x.invalid").searchParams.get("to");
      if (to) s = to.trim();
    } catch {
      /* fall through */
    }
  }
  if (ADDR.test(s)) return { kind: "address", address: s as `0x${string}` };
  if (PAY_TOKEN_RE.test(s) || SARRAF_SLUG_RE.test(s) || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) || /^(\+|00)\d{7,15}$/.test(s.replace(/[\s\-().]/g, "")))
    return { kind: "query", q: s };
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s);
      const a = j.account ?? j.address;
      if (typeof a === "string" && ADDR.test(a)) return { kind: "address", address: a as `0x${string}` };
    } catch {
      /* not json */
    }
  }
  // A bare "0x…" that is not a full address is a mistyped address, not a handle.
  const explicit = s.startsWith("@");
  const h = (explicit ? s.slice(1) : s).toLowerCase();
  if (isValidHandle(h) && (explicit || !/^0x/i.test(s))) return { kind: "handle", handle: h };
  const m = s.match(/0x[0-9a-fA-F]{40}/);
  if (m) return { kind: "address", address: m[0] as `0x${string}` };
  return { kind: "invalid" };
}

/** A ProtocolGuard cap of type(uint256).max means "no limit": the UI then shows
 *  no cap or headroom, and never prints the number. */
export const hasCap = (cap: bigint): boolean => cap !== 2n ** 256n - 1n;

/** Cap headroom after a redeem of `amount` (outstanding falls by the full amount). */
export function headroomAfterRedeem(cap: bigint, outstanding: bigint, amount: bigint): bigint {
  const o = outstanding > amount ? outstanding - amount : 0n;
  return cap > o ? cap - o : 0n;
}

/**
 * The 7-day average backing a desk needs to certify: the floor, but never
 * below the registry's MIN_ENTRY_TWAB ($1k; audit A1, #78: a dust TWAB
 * certified while the floor rounded to 0).
 */
export function entryThreshold(floor: bigint, minEntry: bigint): bigint {
  return floor > minEntry ? floor : minEntry;
}

/**
 * Native coin a desk must hold before its first, UNSPONSORED deposit (before
 * certification the paymaster does not pay). The bundler wants the op's whole
 * gas prefund up front: gas limits x twice the base fee. Measured on a Celo
 * mainnet fork at the real 200 gwei base fee (ops/prod/dress-rehearsal.sh):
 * 0.5 CELO is refused, 1.5 CELO passes, and the deposit spends about 0.53 CELO.
 * Celo Sepolia's base fee is about 50 gwei, so far less is needed there.
 * Chains not listed get no figure (the generic "keep a little" text).
 */
export const SELF_PAY_MIN_WEI: Readonly<Record<number, bigint>> = {
  42220: 1_500_000_000_000_000_000n, // Celo mainnet: 1.5 CELO
  11142220: 500_000_000_000_000_000n, // Celo Sepolia: 0.5 CELO (what the qa e2e funds)
  31337: 10_000_000_000_000_000n, // local anvil: 0.01 ETH
};

export function selfPayMinimum(chainId: number): bigint | undefined {
  return SELF_PAY_MIN_WEI[chainId];
}

/** Is `balance` (wei) below the chain's minimum? An unknown chain or balance never is. */
export function gasShortfall(balance: bigint | undefined, chainId: number): { short: boolean; min?: bigint } {
  const min = selfPayMinimum(chainId);
  if (min === undefined || balance === undefined) return { short: false, min };
  return { short: balance < min, min };
}

/** 1_500_000_000_000_000_000n -> "1.5" (18 decimals, at most 4 dp, rounded down). */
export function formatNative(wei: bigint): string {
  const w = wei > 0n ? wei : 0n;
  const whole = w / 10n ** 18n;
  const frac = ((w % 10n ** 18n) / 10n ** 14n).toString().padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
