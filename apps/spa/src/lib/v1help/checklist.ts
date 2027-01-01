/**
 * Desk first-run checklist: pure state logic (no React, no clock reads — `now`
 * is passed in) so every state is unit-tested. The dashboard feeds it live
 * on-chain and indexer reads; nothing here is self-reported except "invite
 * shared", which is the desk's own copy/share tap (or implied by a member).
 */

export type StepId = "account" | "gas" | "words" | "backing" | "certified" | "rates" | "invite" | "member";
export type StepStatus = "done" | "todo" | "waiting" | "locked";

export type CertDetail =
  | { kind: "noBacking" }
  | { kind: "short"; floor: bigint } // backing < floor: waiting will never get there
  | { kind: "waiting"; secondsLeft: number } // average still climbing
  | { kind: "cooldown"; secondsLeft: number } // eligible, but evaluated < 24h ago
  | { kind: "notApproved" } // eligible, but the business check is missing
  | { kind: "ready" } // tap Evaluate
  | { kind: "done" };

export type GasDetail = { kind: "ok" | "short"; payments: number };

export interface Step {
  id: StepId;
  status: StepStatus;
}

export interface ChecklistInput {
  /** Desk account connected on this device. */
  address?: string | null;
  /** Payments the desk's network-fee balance still covers; undefined while unknown. */
  payments?: number;
  /** Recovery words are on: without them a desk cannot deposit 1,000, so cannot certify. */
  hasWords: boolean;
  certified: boolean;
  /** Dovizir confirmed the business (SarrafRegistry.isBusinessApproved). */
  approved: boolean;
  /** Has what a sarraf needs to add members before certification (newSarrafNeeds). */
  canAddMembers: boolean;
  backing: bigint;
  twab: bigint;
  floor: bigint;
  /** SarrafRegistry.TWAB_WINDOW in seconds (7 days on mainnet). */
  twabWindow: number;
  /** SarrafRegistry.lastEvaluatedAt (unix seconds, 0 = never). */
  lastEvaluatedAt: number;
  /** Unix seconds. */
  now: number;
  ratesPosted: boolean;
  inviteShared: boolean;
  memberCount: number;
}

export const EVALUATE_COOLDOWN = 24 * 60 * 60;

/** The network-fee balance: the desk pays its own and its members' fees. */
export function gasDetail(i: Pick<ChecklistInput, "payments">): GasDetail | null {
  if (i.payments === undefined) return null;
  return { kind: i.payments > 0 ? "ok" : "short", payments: i.payments };
}

/**
 * Seconds until the 7-day average reaches the floor, if backing stays as it
 * is now. Exact for a desk whose backing went from 0 to `backing` in one
 * deposit (the first-run case): the average then climbs by backing/window per
 * second. Bounded by one full window, after which the average IS the backing.
 * null when backing is below the floor (waiting never gets there).
 */
export function secondsToEligible(twab: bigint, floor: bigint, backing: bigint, window: number): number | null {
  if (twab >= floor) return 0;
  if (backing <= 0n || backing < floor) return null;
  const w = BigInt(Math.max(1, Math.floor(window)));
  const s = ((floor - twab) * w + backing - 1n) / backing; // ceil
  return Number(s < w ? s : w);
}

export function certDetail(i: ChecklistInput): CertDetail {
  if (i.certified) return { kind: "done" };
  if (i.backing <= 0n) return { kind: "noBacking" };
  const eta = secondsToEligible(i.twab, i.floor, i.backing, i.twabWindow);
  if (eta === null) return { kind: "short", floor: i.floor };
  const cooldownLeft = i.lastEvaluatedAt > 0 ? i.lastEvaluatedAt + EVALUATE_COOLDOWN - i.now : 0;
  if (eta > 0 && eta >= cooldownLeft) return { kind: "waiting", secondsLeft: eta };
  if (cooldownLeft > 0) return { kind: "cooldown", secondsLeft: cooldownLeft };
  if (!i.approved) return { kind: "notApproved" };
  return { kind: "ready" };
}

export function deskChecklist(i: ChecklistInput): Step[] {
  const gas = gasDetail(i);
  const member = i.memberCount > 0;
  const steps: Step[] = [
    { id: "account", status: i.address ? "done" : "todo" },
    { id: "gas", status: gas?.kind === "ok" ? "done" : "todo" },
    { id: "words", status: i.hasWords ? "done" : "todo" },
    { id: "backing", status: i.backing > 0n || i.certified ? "done" : "todo" },
    {
      id: "certified",
      status: (() => {
        const c = certDetail(i);
        if (c.kind === "done") return "done";
        if (c.kind === "waiting" || c.kind === "cooldown" || c.kind === "notApproved") return "waiting";
        if (c.kind === "noBacking") return "locked";
        return "todo";
      })(),
    },
    { id: "rates", status: i.ratesPosted ? "done" : "todo" },
    { id: "invite", status: i.inviteShared || member ? "done" : "todo" },
    { id: "member", status: member ? "done" : i.certified || i.canAddMembers ? "todo" : "locked" },
  ];
  return steps;
}

export function checklistComplete(steps: Step[]): boolean {
  return steps.every((s) => s.status === "done");
}

/** Split a countdown into whole days/hours for the "about 2 d 5 h" label. */
export function etaParts(seconds: number): { days: number; hours: number; minutes: number } {
  const s = Math.max(0, Math.ceil(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.ceil((s % 3600) / 60);
  return { days, hours, minutes };
}


// ---- local, per-desk flags (this device only) -------------------------------

const INVITE_KEY = (a: string) => `dovizir.desk.inviteShared.${a.toLowerCase()}`;
const DISMISS_KEY = (a: string) => `dovizir.desk.checklistDismissed.${a.toLowerCase()}`;

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function markInviteShared(address: string): void {
  store()?.setItem(INVITE_KEY(address), "1");
}
export function wasInviteShared(address: string): boolean {
  return store()?.getItem(INVITE_KEY(address)) === "1";
}
export function dismissChecklist(address: string): void {
  store()?.setItem(DISMISS_KEY(address), "1");
}
export function isChecklistDismissed(address: string): boolean {
  return store()?.getItem(DISMISS_KEY(address)) === "1";
}
