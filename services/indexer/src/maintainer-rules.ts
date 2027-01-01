/**
 * Rules that open a `suspicious` decision for the maintainer: a pattern that MAY
 * be an attack. They only count; a person looks and decides.
 *
 * Pure: no database, no clock, no chain. Every number is in {@link SUSPICIOUS}.
 * A rule needs BOTH a size that matters and a share that is unusual (where a
 * share makes sense), so a small sarraf's busy afternoon is not an alarm, and
 * neither is a large sarraf's ordinary day.
 */
import type { Address } from "viem";
import type { IndexedEvent } from "./types.js";

const HOUR = 3_600;
const DAY = 86_400;
const CELO = 10n ** 18n;
const USDT = 10n ** 6n;
const ZERO = "0x0000000000000000000000000000000000000000";

/** All thresholds. "At least" everywhere: the number itself already alarms. */
export const SUSPICIOUS = {
  /**
   * Much of one sarraf's USDT leaves within an hour: a run, a stolen key, or a
   * fault being used. 30% in an hour is far above a busy day, and under 5,000
   * USDT two or three ordinary customers would be enough to reach 30%.
   */
  redeemBurst: { windowS: HOUR, minUsdt: 5_000n * USDT, minSharePct: 30n },
  /**
   * One sarraf adds accounts faster than a person meets customers: 50 a day is
   * one every ten minutes for eight hours. A desk that is always this busy is
   * compared with itself: five times its own daily average of the last 30 days.
   */
  newAccounts: { windowS: DAY, minAccounts: 50, timesUsual: 5, usualDays: 30 },
  /**
   * Each side may refuse one drawn judge per dispute, which is normal. The same
   * account doing it in 3 different deals in a month may be steering towards a
   * friendly judge. Parts of one deal count once. A judge refused by 5
   * different accounts may be a bad judge; fewer is ordinary, since judges are few.
   */
  judgeRefusals: { windowS: 30 * DAY, minDeals: 3, minRefusers: 5 },
  /**
   * Gas paid for others is drained. A payment costs about 0.06 CELO (300,000
   * gas at 200 gwei), so 20 CELO an hour is over 300 payments through one
   * sarraf. Dovizir's own balance pays only for rare security calls and is
   * about 100 CELO: 5 an hour would empty it in a day. Both must also be five
   * times that payer's average hour of the last 7 days.
   */
  sponsoredGas: { windowS: HOUR, minTankWei: 20n * CELO, minOwnWei: 5n * CELO, timesUsual: 5n, usualHours: 7 * 24 },
} as const;

export type SuspiciousRule = "redeem-burst" | "new-accounts" | "judge-refusals" | "judge-refused" | "sponsored-gas";

/** Becomes a decision: kind "suspicious", `subject`, ref = `rule`, `facts`. */
export interface SuspiciousFinding {
  rule: SuspiciousRule;
  /** The sarraf (or the party, or the judge); null = Dovizir's own gas balance. */
  subject: Address | null;
  /** Plain decimal strings; USDT in 6-decimal units, CELO in wei. */
  facts: Record<string, string>;
}

/** One TomanEscrow.JudgeRefused log. */
export interface JudgeRefusal {
  dealId: string;
  by: string;
  refused: string;
  at: number;
}

/** Inside the `windowS` seconds that end now. */
const within = (at: number, now: number, windowS: number) => at > now - windowS && at <= now;

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const i of items) {
    const k = key(i).toLowerCase();
    const list = out.get(k);
    if (list) list.push(i);
    else out.set(k, [i]);
  }
  return out;
}

const named = (events: IndexedEvent[], contract: IndexedEvent["contract"], event: string) =>
  events.filter((e) => e.contract === contract && e.event === event);

const sum = (events: IndexedEvent[], arg: string) => events.reduce((n, e) => n + BigInt(e.args[arg] ?? "0"), 0n);

/** @param backing each sarraf's USDT in the pool NOW (lower-case address). Needs 1 hour of events. */
export function redeemBurst(events: IndexedEvent[], backing: ReadonlyMap<string, bigint>, now: number): SuspiciousFinding[] {
  const t = SUSPICIOUS.redeemBurst;
  const recent = named(events, "reservePool", "Redeemed").filter((e) => within(e.blockTime, now, t.windowS));
  const out: SuspiciousFinding[] = [];
  for (const [sarraf, redeems] of groupBy(recent, (e) => e.args.sarraf)) {
    const left = backing.get(sarraf);
    // Unknown backing: the share cannot be worked out, so the size alone decides.
    const redeemed = sum(redeems, "amount");
    const sharePct = left === undefined ? null : redeemed === 0n ? 0n : (redeemed * 100n) / (left + redeemed);
    if (redeemed < t.minUsdt || (sharePct !== null && sharePct < t.minSharePct)) continue;
    out.push({
      rule: "redeem-burst",
      subject: sarraf as Address,
      facts: {
        amount: redeemed.toString(),
        ...(sharePct === null ? {} : { sharePct: sharePct.toString() }),
        holders: groupBy(redeems, (e) => e.args.holder).size.toString(),
        windowS: String(t.windowS),
      },
    });
  }
  return out;
}

/** Needs 31 days of events. Accounts that moved from another sarraf are not new and not counted. */
export function newAccounts(events: IndexedEvent[], now: number): SuspiciousFinding[] {
  const t = SUSPICIOUS.newAccounts;
  const out: SuspiciousFinding[] = [];
  for (const [sarraf, added] of groupBy(named(events, "memberRegistry", "MemberAdded"), (e) => e.args.sarraf)) {
    const count = (list: IndexedEvent[]) => groupBy(list, (e) => e.args.member).size;
    const today = count(added.filter((e) => within(e.blockTime, now, t.windowS)));
    const before = count(added.filter((e) => within(e.blockTime, now - t.windowS, t.usualDays * DAY)));
    // today >= timesUsual * before / usualDays, without fractions
    if (today < t.minAccounts || today * t.usualDays < t.timesUsual * before) continue;
    out.push({
      rule: "new-accounts",
      subject: sarraf as Address,
      facts: { accounts: String(today), usualPerDay: String(Math.round(before / t.usualDays)), windowS: String(t.windowS) },
    });
  }
  return out;
}

/** Needs 30 days of refusals. Finds the party that refuses often, and the judge many refuse. */
export function judgeRefusals(refusals: JudgeRefusal[], now: number): SuspiciousFinding[] {
  const t = SUSPICIOUS.judgeRefusals;
  const recent = refusals.filter((r) => within(r.at, now, t.windowS));
  const out: SuspiciousFinding[] = [];
  for (const [by, list] of groupBy(recent, (r) => r.by)) {
    const deals = groupBy(list, (r) => r.dealId).size;
    if (deals >= t.minDeals)
      out.push({ rule: "judge-refusals", subject: by as Address, facts: { deals: String(deals), windowS: String(t.windowS) } });
  }
  for (const [judge, list] of groupBy(recent, (r) => r.refused)) {
    const refusers = groupBy(list, (r) => r.by).size;
    if (refusers >= t.minRefusers)
      out.push({ rule: "judge-refused", subject: judge as Address, facts: { refusers: String(refusers), windowS: String(t.windowS) } });
  }
  return out;
}

/** Needs 7 days and 1 hour of events. `sarraf` = zero in the event means Dovizir's own balance paid. */
export function sponsoredGas(events: IndexedEvent[], now: number): SuspiciousFinding[] {
  const t = SUSPICIOUS.sponsoredGas;
  const out: SuspiciousFinding[] = [];
  for (const [payer, ops] of groupBy(named(events, "paymaster", "Sponsored"), (e) => e.args.sarraf)) {
    const own = payer === ZERO;
    const recent = ops.filter((e) => within(e.blockTime, now, t.windowS));
    const spent = sum(recent, "actualGasCost");
    const before = sum(ops.filter((e) => within(e.blockTime, now - t.windowS, t.usualHours * HOUR)), "actualGasCost");
    if (spent < (own ? t.minOwnWei : t.minTankWei) || spent * BigInt(t.usualHours) < t.timesUsual * before) continue;
    out.push({
      rule: "sponsored-gas",
      subject: own ? null : (payer as Address),
      facts: {
        wei: spent.toString(),
        usualWeiPerHour: (before / BigInt(t.usualHours)).toString(),
        operations: String(recent.length),
        accounts: String(groupBy(recent, (e) => e.args.sender).size),
        windowS: String(t.windowS),
      },
    });
  }
  return out;
}

export interface SuspiciousInput {
  /** Indexed events of at least the last {@link SUSPICIOUS_LOOKBACK_S} seconds (gas: {@link GAS_WINDOW_S}); more does no harm. */
  events: IndexedEvent[];
  backing: ReadonlyMap<string, bigint>;
  refusals: JudgeRefusal[];
  /** Unix seconds: the chain's time, not the server's. */
  now: number;
}

/** What sponsoredGas reads. */
export const GAS_WINDOW_S = SUSPICIOUS.sponsoredGas.usualHours * HOUR + SUSPICIOUS.sponsoredGas.windowS;
export const SUSPICIOUS_LOOKBACK_S = (SUSPICIOUS.newAccounts.usualDays + 1) * DAY;

export function findSuspicious({ events, backing, refusals, now }: SuspiciousInput): SuspiciousFinding[] {
  return [
    ...redeemBurst(events, backing, now),
    ...newAccounts(events, now),
    ...judgeRefusals(refusals, now),
    ...sponsoredGas(events, now),
  ];
}
