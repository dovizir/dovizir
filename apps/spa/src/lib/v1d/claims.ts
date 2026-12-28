/** Running-cost claims (CostTreasury): pure helpers for what the screens show. */

export const VOTING_DAYS = 7;
export const MAX_CLAIM_TEXT = 200;

export type ClaimStatus = "voting" | "owed" | "paid" | "rejected" | "withdrawn";

export function claimStatus(
  c: { filedAt: bigint; withdrawn: boolean; amount: bigint; paid: bigint },
  rejected: boolean,
  now: number,
): ClaimStatus {
  if (c.withdrawn) return "withdrawn";
  if (now < Number(c.filedAt) + VOTING_DAYS * 86_400) return "voting";
  if (rejected) return "rejected";
  return c.paid >= c.amount ? "paid" : "owed";
}

/** "No" as a percentage of all backing, one decimal, rounded down (a claim at
 *  exactly a third must not read as above it). */
export function noShare(no: bigint, total: bigint): string {
  if (total <= 0n) return "0";
  const tenths = (no * 1000n) / total;
  return tenths % 10n === 0n ? `${tenths / 10n}` : `${tenths / 10n}.${tenths % 10n}`;
}

/** Only https links are made clickable: the text is the maintainer's. */
export function safeLink(link: string): string | null {
  try {
    const u = new URL(link);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** CostTreasury.LONG_STANDING (seconds) and MIN_STANDING: the one-each count. */
export const LONG_STANDING = 90n * 86_400n;
export const MIN_STANDING = 3;
