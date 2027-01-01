/**
 * Which decisions the maintainer app shows, from the indexed chain events and a
 * few live reads. Pure: every rule returns what should be open NOW, and which
 * decisions it was able to judge (maintainer-store.ts closes the rest of those).
 *
 *   business-check    a sarraf backs the certification minimum and only the
 *                     check of its business is missing. The chain has no
 *                     request for it, so reaching the minimum is the request
 *   business-recheck  an approval in force is a year old, or the sarraf has
 *                     changed what it told about its business since
 *   order-appeal      a shop order only the maintainer can judge now
 *   cost-claim        a filed cost can be paid, or was voted down
 *   gas-low           a balance of ours that pays network fees runs low
 *   suspicious        a pattern found by the watch rules (maintainer-rules.ts)
 *   health            a service is down or behind
 */
import { decisionId, shopDueAt, SHOP_WINDOWS, type MaintainerDecisionKind } from "@dovizir/sdk";
import {
  approvalOf,
  certificationFloors,
  certStatus,
  chainNow,
  exitFloor,
  knownSarrafs,
  supplyCheckpoints,
  suspensionOf,
  twab,
} from "./derive.js";
import { belowMinimum, sarrafLogs } from "./sarraf-logs.js";
import { deriveShop } from "./shop.js";
import type { DB } from "./db.js";
import type { RuleResult, Wanted } from "./maintainer-store.js";
import type { FindSuspicious, SuspiciousInput } from "./maintainer-suspicious.js";
import type { IndexedEvent } from "./types.js";

const DAY = 86_400;
export const RECHECK_AFTER_S = 365 * DAY;
/** An appeal is urgent when this little is left: after the deadline the earlier ruling stands. */
export const APPEAL_URGENT_S = 3 * DAY;

const ofKind =
  (kind: MaintainerDecisionKind) =>
  (d: { kind: MaintainerDecisionKind }): boolean =>
    d.kind === kind;

// ---------------------------------------------------------------- business

/** An approved sarraf that changed its business details since (business-details.ts). Each change has its own `ref`. */
export interface BusinessChange {
  sarraf: string;
  ref: string;
  approvedAt: number;
  changedAt: number;
  deleted: boolean;
}
export type BusinessRechecks = (db: DB, events: IndexedEvent[], now: number) => BusinessChange[];

/** `changes` null: they could not be read, so no recheck is judged. */
export function businessRules(
  events: IndexedEvent[],
  now: number,
  open: Set<string>,
  nameOf: (sarraf: string) => string | undefined = () => undefined,
  changes: BusinessChange[] | null = [],
): RuleResult[] {
  const checks: Wanted[] = [];
  const rechecks: Wanted[] = [];
  const entry = certificationFloors(events, now).entry;
  const sarrafs = new Set(knownSarrafs(events));
  for (const e of events) if (e.contract === "sarrafRegistry" && e.event === "BusinessApproved") sarrafs.add(e.args.sarraf.toLowerCase());

  const logs = sarrafLogs(events);
  for (const s of sarrafs) {
    const log = logs.of(s);
    if (belowMinimum(log, s)) continue;
    const name = nameOf(s);
    const base = { urgency: "routine" as const, subject: s, dueAt: null };
    const approval = approvalOf(log.registry, s, now);
    if (approval) {
      const change = changes?.find((c) => c.sarraf.toLowerCase() === s);
      // A withdrawal already announced is the approver's answer, until the sarraf changes something.
      if (!change && (approval.endsAt !== undefined || now - approval.approvedAt < RECHECK_AFTER_S)) continue;
      rechecks.push({
        ...base,
        kind: "business-recheck",
        ref: change?.ref ?? "",
        dueAt: approval.endsAt ?? null,
        facts: {
          ...(name ? { name } : {}),
          approvedAt: String(approval.approvedAt),
          ...(change ? { changedAt: String(change.changedAt), deleted: change.deleted ? "1" : "0" } : {}),
        },
      });
      continue;
    }
    if (certStatus(log.registry, s, chainNow(events, now))) continue;
    const suspended = suspensionOf(log.registry, s);
    if (suspended && now >= suspended.from) continue;
    // After a withdrawal the sarraf asks again by depositing again.
    let endedAt = 0;
    let lastDeposit = 0;
    for (const e of [...log.registry, ...log.pool]) {
      if (e.contract === "sarrafRegistry" && e.event === "BusinessApprovalWithdrawn" && e.args.sarraf.toLowerCase() === s) endedAt = Number(e.args.from);
      else if (e.contract === "reservePool" && e.event === "Deposited" && e.args.sarraf.toLowerCase() === s) lastDeposit = e.blockTime;
    }
    if (endedAt && lastDeposit <= endedAt) continue;

    const cps = supplyCheckpoints(log.pool, s);
    const backing = cps.at(-1)?.balance ?? 0n;
    const average = twab(cps, now);
    // Once open it stays until the sarraf is clearly below (the registry's 90% line).
    const line = open.has(decisionId("business-check", s, "")) ? exitFloor(entry) : entry;
    if (backing < line && average < line) continue;
    checks.push({
      ...base,
      kind: "business-check",
      ref: "",
      facts: { ...(name ? { name } : {}), backing: backing.toString(), average: average.toString(), minimum: entry.toString() },
    });
  }
  return [
    { judges: ofKind("business-check"), wanted: checks },
    { judges: changes ? ofKind("business-recheck") : () => false, wanted: rechecks },
  ];
}

// ------------------------------------------------------------- shop orders

/** Appealed orders, and disputes whose sarraf cannot judge or did not in time (ShopEscrow.decide). */
export function appealRule(events: IndexedEvent[], now: number, maintainer: string | null): RuleResult {
  const wanted: Wanted[] = [];
  const logs = sarrafLogs(events);
  for (const o of deriveShop(events, maintainer).orders.values()) {
    let stage: "appealed" | "unjudged";
    if (o.status === "appealed") stage = "appealed";
    else if (o.status === "disputed") {
      const { registry } = logs.of(o.sarraf);
      const suspended = suspensionOf(registry, o.sarraf);
      const canJudge =
        o.sarraf !== o.buyer && o.sarraf !== o.shop && certStatus(registry, o.sarraf, chainNow(events, now)) && !(suspended && now >= suspended.from);
      if (canJudge && now < o.since + SHOP_WINDOWS.sarraf) continue;
      stage = "unjudged";
    } else continue;
    const dueAt = shopDueAt(o.status, o.since, o.shipDays);
    wanted.push({
      kind: "order-appeal",
      urgency: dueAt - now <= APPEAL_URGENT_S ? "urgent" : "routine",
      subject: o.shop,
      ref: String(o.id),
      // toBuyer: what the sarraf ruled (appealed), or the last offer.
      facts: { stage, amount: o.amount, toBuyer: o.toBuyer, sarraf: o.sarraf },
      dueAt,
    });
  }
  return { judges: ofKind("order-appeal"), wanted };
}

// ------------------------------------------------------------- cost claims

export interface ClaimState {
  id: number;
  amount: bigint;
  paid: bigint;
  /** End of the 7 days in which it can be opposed. */
  endsAt: number;
  /** More "no" than a claim survives; final after `endsAt`. */
  rejected: boolean;
}

/** Nothing can be done about a claim that was voted down: it is shown this long, then it closes. */
export const VOTED_DOWN_SHOWN_S = 30 * DAY;

/** CostTreasury.payClaims: oldest first, as far as the funds go. An unfunded claim has nothing to decide. */
export function costClaimRule(claims: ClaimState[], funds: bigint, now: number): RuleResult {
  const wanted: Wanted[] = [];
  let free = funds;
  for (const c of claims) {
    if (now < c.endsAt) continue;
    const due = c.amount - c.paid;
    const payable = c.rejected ? 0n : due < free ? due : free;
    free -= payable;
    if (c.rejected ? now >= c.endsAt + VOTED_DOWN_SHOWN_S : payable === 0n) continue;
    wanted.push({
      kind: "cost-claim",
      urgency: "routine",
      subject: null,
      ref: String(c.id),
      facts: { state: c.rejected ? "voted-down" : "payable", amount: c.amount.toString(), paid: c.paid.toString(), payable: payable.toString() },
      dueAt: null,
    });
  }
  return { judges: ofKind("cost-claim"), wanted };
}

// --------------------------------------------------------------------- gas

export interface GasReading {
  role: "paymaster" | "executor" | "utility" | "keeper";
  address: string;
  /** null: the read failed, nothing is known. */
  balance: bigint | null;
  minimum: bigint;
  /** What it loses a day, where that is known. */
  burnPerDay?: bigint;
}

export const GAS_LOW_DAYS = 7n;
export const GAS_URGENT_DAYS = 2n;

/** Low: under the minimum, or under 7 days of use. Urgent: under a quarter of it, or 2 days. */
export function gasRule(readings: GasReading[], open: Set<string>): RuleResult {
  const wanted: Wanted[] = [];
  const unknown = new Set<string>();
  for (const g of readings) {
    const subject = g.address.toLowerCase();
    if (g.balance === null) {
      unknown.add(`${subject}:${g.role}`);
      continue;
    }
    const burn = g.burnPerDay ?? 0n;
    const was = open.has(decisionId("gas-low", subject, g.role));
    // Closes a quarter above the line, so a balance at the line does not come and go.
    const scaled = was ? (g.balance * 4n) / 5n : g.balance;
    if (scaled >= g.minimum && scaled >= burn * GAS_LOW_DAYS) continue;
    wanted.push({
      kind: "gas-low",
      urgency: g.balance < g.minimum / 4n || g.balance < burn * GAS_URGENT_DAYS ? "urgent" : "routine",
      subject,
      ref: g.role,
      facts: { balance: g.balance.toString(), minimum: g.minimum.toString(), burnPerDay: burn.toString() },
      dueAt: null,
    });
  }
  return { judges: (d) => d.kind === "gas-low" && !unknown.has(`${d.subject}:${d.ref}`), wanted };
}

// -------------------------------------------------------------- suspicious

/** It is part of a decision's id, which is part of a path (at most 100 characters). */
const RULE_NAME = /^[a-z0-9-]{1,40}$/;

/**
 * Throws when the rules do, or when a finding is malformed: then nothing is judged.
 * `complete` false: part of the input is missing, so a pattern not found may still be there.
 */
export function suspiciousRule(find: FindSuspicious, input: SuspiciousInput, complete = true): RuleResult {
  return {
    judges: complete ? ofKind("suspicious") : () => false,
    untilSeen: true,
    wanted: find(input).map((f) => {
      if (!RULE_NAME.test(f.rule)) throw new Error("bad rule name");
      return {
        kind: "suspicious",
        urgency: "urgent",
        subject: f.subject === null ? null : checkedAddress(f.subject),
        ref: f.rule,
        facts: checkedFacts(f.facts),
        dueAt: null,
      };
    }),
  };
}

function checkedAddress(a: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error("bad subject");
  return a.toLowerCase();
}

const checkedFacts = (f: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(f).slice(0, 20).map(([k, v]) => [k.slice(0, 40), String(v).slice(0, 200)]));

// ------------------------------------------------------------------ health

export type Health = "up" | "down" | "unknown";

export function healthRule(states: Record<string, { health: Health; facts?: Record<string, string> }>): RuleResult {
  return {
    // A service no longer watched is judged too, so its decision does not stay for ever.
    judges: (d) => d.kind === "health" && states[d.ref]?.health !== "unknown",
    wanted: Object.entries(states)
      .filter(([, s]) => s.health === "down")
      .map(([ref, s]) => ({ kind: "health", urgency: "urgent", subject: null, ref, facts: s.facts ?? {}, dueAt: null })),
  };
}
