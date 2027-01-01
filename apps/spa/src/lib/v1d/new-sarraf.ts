/**
 * What a sarraf without a live certification needs before it can add a member
 * (MemberRegistry.addMemberWithConsent). Pure, so it is unit-tested.
 */
export interface NewSarrafInput {
  /** SarrafRegistry.isLive: such a sarraf needs none of this. */
  live: boolean;
  suspended: boolean;
  backing: bigint;
  minBacking: bigint;
  /** tankOf: the network-fee balance, locked part included. */
  tank: bigint;
  /** MemberRegistry.newSarrafGas. */
  gas: bigint;
  /** What the paymaster sets aside from the tank while the call itself runs. */
  perOp: bigint;
}

export type NewSarrafNeed = "usdt" | "gas";

/** The balance needed for the call to go through when the tank also pays for it. */
export const gasNeeded = (i: Pick<NewSarrafInput, "gas" | "perOp">): bigint => i.gas + i.perOp;

export function newSarrafNeeds(i: NewSarrafInput): NewSarrafNeed[] {
  if (i.live) return [];
  const needs: NewSarrafNeed[] = [];
  if (i.backing < i.minBacking) needs.push("usdt");
  if (i.tank < gasNeeded(i)) needs.push("gas");
  return needs;
}

/** Whether a request's consent can still be used at `now` (unix seconds). */
export const consentUsable = (c: { deadline: number } | undefined, now: number): boolean => !!c && c.deadline > now;

/** wei -> whole coins, rounded up (`up`) or down to one decimal. */
export function coins(wei: bigint, up: boolean): string {
  const tenth = 10n ** 17n;
  const n = up ? (wei + tenth - 1n) / tenth : wei / tenth;
  return n % 10n === 0n ? `${n / 10n}` : `${n / 10n}.${n % 10n}`;
}

/** An approval this old is due for another check (it does not lapse by itself). */
export const RECHECK_AFTER = 365 * 86400;
export const recheckDue = (approvedAt: number, now: number): boolean => approvedAt > 0 && now - approvedAt >= RECHECK_AFTER;
