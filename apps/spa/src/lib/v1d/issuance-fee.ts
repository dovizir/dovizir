/**
 * Pure arithmetic for the issuance fee, mirroring ReservePool:
 *  - free until cumulative network issuance EXCEEDS $10M (the crossing deposit
 *    included), then the guard's rate (<= 10 bps), rounded UP;
 *  - early adopters (first certified within 182 days of deployment AND more
 *    than $100k issued before activation) pay nothing for 182 days after it;
 *  - the fee comes out of the USDT deposited: the desk gets hawala for the rest.
 * Unit-tested in issuance-fee.test.ts.
 */
export const FEE_ACTIVATION_VOLUME = 10_000_000_000_000n; // $10M, 6 dp
export const EARLY_VOLUME = 100_000_000_000n; // $100k
export const EARLY_WINDOW_S = 182 * 86_400;
export const EXEMPTION_S = 182 * 86_400;

export interface FeeState {
  totalIssued: bigint;
  /** 0 = not active yet. Unix seconds. */
  activatedAt: number;
  deployedAt: number;
  rateBps: bigint;
  /** This desk's deposits before activation. */
  issuedBeforeFee: bigint;
  /** 0 = never certified. */
  firstCertifiedAt: number;
}

/** Why this desk does or does not pay. */
export type Exemption =
  /** Exempt now, until `until`. */
  | { kind: "exempt"; until: number }
  /** Both conditions met; the fee is not active yet. */
  | { kind: "qualified" }
  /** Still possible: certified (or can be) in the window, volume short. */
  | { kind: "earning"; issued: bigint; certifyBy: number; certified: boolean }
  /** The exemption was earned and has run out. */
  | { kind: "ended"; at: number }
  /** Not eligible. */
  | { kind: "none" };

export function exemption(s: FeeState, now: number): Exemption {
  const certifyBy = s.deployedAt + EARLY_WINDOW_S;
  const certifiedInTime = s.firstCertifiedAt !== 0 && s.firstCertifiedAt <= certifyBy;
  const early = certifiedInTime && s.issuedBeforeFee > EARLY_VOLUME;
  if (s.activatedAt !== 0) {
    if (!early) return { kind: "none" };
    const until = s.activatedAt + EXEMPTION_S;
    return now < until ? { kind: "exempt", until } : { kind: "ended", at: until };
  }
  if (early) return { kind: "qualified" };
  const canStillCertify = s.firstCertifiedAt === 0 && now <= certifyBy;
  if (certifiedInTime || canStillCertify)
    return { kind: "earning", issued: s.issuedBeforeFee, certifyBy, certified: certifiedInTime };
  return { kind: "none" };
}

/** The rate this desk pays on a deposit made now, in bps. */
export function payingBps(s: FeeState, now: number): bigint {
  if (s.activatedAt === 0 || exemption(s, now).kind === "exempt") return 0n;
  return s.rateBps;
}

export function issuanceFee(amount: bigint, bps: bigint): bigint {
  return amount > 0n ? (amount * bps + 9_999n) / 10_000n : 0n;
}

/** What a deposit of `amount` USDT takes as fee and mints as hawala. */
export function depositQuote(amount: bigint, bps: bigint): { fee: bigint; minted: bigint } {
  const fee = issuanceFee(amount, bps);
  return { fee, minted: amount > fee ? amount - fee : 0n };
}

/** Progress to the $10M switch, 0–100. */
export function activationPercent(totalIssued: bigint): number {
  if (totalIssued >= FEE_ACTIVATION_VOLUME) return 100;
  return Number((totalIssued * 1000n) / FEE_ACTIVATION_VOLUME) / 10;
}

/** 10n bps -> "0.1". */
export const bpsPercent = (bps: bigint): string => (Number(bps) / 100).toString();
