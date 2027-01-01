/** What the decision inbox shows and to whom. Pure: no network, no chain. */
import { decisionId, type MaintainerDecision, type MaintainerDecisionKind, type MaintainerEvidence } from "@dovizir/sdk";

/** Decided by the business approver; everything else by the maintainer. */
const BUSINESS: readonly MaintainerDecisionKind[] = ["business-check", "business-recheck"];
export const isBusiness = (kind: MaintainerDecisionKind) => BUSINESS.includes(kind);

export interface Roles {
  maintainer: boolean;
  approver: boolean;
  /** False: nobody is named as approver, so nobody can sign a business check. */
  approverNamed: boolean;
}

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const isZero = (a: string) => /^0x0{40}$/i.test(a);

export function rolesOf(account: string, chain: { maintainer: string; approver: string }): Roles {
  const approverNamed = !isZero(chain.approver);
  return {
    maintainer: same(account, chain.maintainer),
    approver: approverNamed && same(account, chain.approver),
    approverNamed,
  };
}

/** May this account sign for this kind? */
export const canSign = (r: Roles, kind: MaintainerDecisionKind) => (isBusiness(kind) ? r.approver : r.maintainer);

/** May it stop the alerts? The maintainer hears of business checks while no approver is named. */
export const canAcknowledge = (r: Roles, kind: MaintainerDecisionKind) =>
  isBusiness(kind) ? r.approver || (r.maintainer && !r.approverNamed) : r.maintainer;

/** The server already filters; an approver is never shown more, whatever it sends. */
export const visibleTo = (r: Roles, list: readonly MaintainerDecision[]) =>
  list.filter((d) => r.maintainer || (r.approver && isBusiness(d.kind)));

/** What an unapproved sarraf has in the pool; any other decision comes before those checks. */
const backing = (d: MaintainerDecision): bigint | null => (d.kind === "business-check" ? digits(d.facts.backing) ?? 0n : null);
const byBacking = (a: bigint | null, b: bigint | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a > b ? -1 : 1);

/** Urgent first, then the nearest deadline (none = last), then business checks by what the sarraf has in the pool, then the oldest. */
export function sortDecisions(list: readonly MaintainerDecision[]): MaintainerDecision[] {
  const urgent = (d: MaintainerDecision) => (d.urgency === "urgent" ? 0 : 1);
  const due = (d: MaintainerDecision) => d.dueAt ?? Number.MAX_SAFE_INTEGER;
  return [...list].sort((a, b) => urgent(a) - urgent(b) || due(a) - due(b) || byBacking(backing(a), backing(b)) || a.openedAt - b.openedAt || a.id.localeCompare(b.id));
}

/** The id says what the decision is about; one that disagrees with its own fields is not acted on. */
export const isConsistent = (d: MaintainerDecision) => d.id === decisionId(d.kind, d.subject, d.ref);

/** What the collector can report (`check`), and the rules that warn (the ref of a `suspicious` decision). */
export const CHECKS = [
  "details-given", "website-live", "website-prices", "website-history", "price-history", "domain-age",
  "telegram-history", "telegram-prices", "instagram-public", "phone", "address", "account-shown",
] as const;
export const RULES = ["redeem-burst", "new-accounts", "judge-refusals", "judge-refused", "sponsored-gas"] as const;
/** Whose network-fee balance is low (the ref of `gas-low`), and the services watched (the ref of `health`). */
export const PAYERS = ["paymaster", "executor", "utility", "keeper"] as const;
export const SERVICES = ["chain", "sync", "rules", "app", "bundler", "alerts"] as const;
/** In the order they are shown: a decision turns on the problems. */
export const VERDICTS = ["problem", "unknown", "ok"] as const;

/** The code if this app has words for it. Null for a newer one: that is shown as its plain code. */
export const known = <T extends string>(codes: readonly T[], code: unknown): T | null => codes.find((c) => c === code) ?? null;

/** The fee reserve refuses a plain transfer: it is filled by a call, in the Money tab. The others are wallets. */
export const isReserve = (d: MaintainerDecision) => d.kind === "gas-low" && d.ref === "paymaster";

/** Anything but a clear ok or problem counts as not checked, never as a pass. */
export const verdictOf = (e: Pick<MaintainerEvidence, "verdict">) => known(VERDICTS, e.verdict) ?? "unknown";

/** Evidence links: plain https, no credentials, nothing else. The host is kept apart so that it can stand out. */
export function evidenceLink(url: string | undefined): { href: string; host: string; path: string } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return { href: u.href, host: u.host, path: u.href.slice(u.origin.length).replace(/^\/$/, "") };
  } catch {
    return null;
  }
}

/** Text written by others: no control or direction-changing characters, and never endless. */
export const plainText = (s: unknown, max = 500): string =>
  typeof s === "string"
    ? s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, " ").trim().slice(0, max)
    : "";

/** How long is left, in the largest unit that still says something. */
export function timeLeft(dueAt: number, now: number): { key: "days" | "hours" | "soon" | "over"; n: number } {
  const s = dueAt - now;
  if (s <= 0) return { key: "over", n: 0 };
  if (s >= 2 * 86_400) return { key: "days", n: Math.floor(s / 86_400) };
  if (s >= 2 * 3_600) return { key: "hours", n: Math.floor(s / 3_600) };
  return { key: "soon", n: 0 };
}

/** A whole non-negative number from the server, or null. */
export const digits = (v: string | undefined): bigint | null => (v && /^\d{1,78}$/.test(v) ? BigInt(v) : null);

/** When an approved business changed its details (unix seconds). Null: this recheck is the yearly one. */
export const detailsChangedAt = (d: MaintainerDecision): bigint | null => (d.kind === "business-recheck" ? digits(d.facts.changedAt) : null);
