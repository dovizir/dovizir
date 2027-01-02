/**
 * The maintainer app: what the server tells it, and nothing it could be tricked with.
 *
 * The server watches and prepares; a person decides and signs with their own key.
 * So a decision carries FACTS (kind, subject, evidence), never calldata: the app
 * builds every transaction itself from `kind`, `subject` and `ref`, reads the chain
 * again before asking for a signature, and never signs something the server sent.
 */
import type { Address } from "viem";

export const MAINTAINER_DECISION_KINDS = [
  "business-check", //   a sarraf asks for certification: approve the business or not
  "business-recheck", // an approval is a year old, or the business changed its details
  "order-appeal", //     a shop order was appealed: refund the buyer or pay the shop
  "cost-claim", //       a filed cost can be paid, or was voted down
  "gas-low", //          our own paymaster deposit or a service key runs low
  "suspicious", //       a pattern that may be an attack: look, and pause if it is one
  "health", //           a service is down or behind
] as const;
export type MaintainerDecisionKind = (typeof MAINTAINER_DECISION_KINDS)[number];

/** `urgent` is pushed at once and repeated until acknowledged; `routine` joins one daily summary. */
export type MaintainerUrgency = "urgent" | "routine";

export interface MaintainerEvidence {
  /** Stable machine name, e.g. "website-live", "price-history", "phone"; the app has the words. */
  check: string;
  verdict: "ok" | "problem" | "unknown";
  /** Plain text found, at most 500 characters. Untrusted: shown as text only. */
  found: string;
  /** https only. Untrusted: opened in a new tab, without a referrer. */
  url?: string;
  checkedAt: number; // unix seconds
}

export interface MaintainerDecision {
  /** Same situation, same id: `${kind}:${subject}:${ref}`, lower case. */
  id: string;
  kind: MaintainerDecisionKind;
  urgency: MaintainerUrgency;
  /** The account or contract it is about, if any. */
  subject: Address | null;
  /** Order id, claim id, rule name…; "" if none. */
  ref: string;
  /** Numbers and short strings for the text, e.g. { amount: "1500000", rule: "redeem-burst" }. */
  facts: Record<string, string>;
  evidence: MaintainerEvidence[];
  /** An opinion of the program that prepared it. Never acts on its own. */
  recommendation: "approve" | "reject" | "look" | null;
  openedAt: number;
  /** When it is too late, or null. */
  dueAt: number | null;
  acknowledgedAt: number | null;
  /** Set when the chain shows it was settled; the app never closes one by itself. */
  closedAt: number | null;
}

/** Pushed to a phone: only this type, never what it is about. `maintainer-urgent` repeats until acknowledged. */
export const MAINTAINER_PUSH_TYPES = ["maintainer-urgent", "maintainer-daily"] as const;

/** The kinds the business approver decides, and the only ones that address sees. */
export const BUSINESS_DECISION_KINDS: readonly MaintainerDecisionKind[] = ["business-check", "business-recheck"];

/** What a collector may send: more is refused (400). */
export const MAINTAINER_EVIDENCE_LIMITS = { perPost: 20, perDecision: 40, found: 500, url: 2000 } as const;

/** GET /maintainer/decisions?state=open|closed — the read session of the maintainer (all kinds) or the
 *  approver (business kinds). With the collector's token: the open decisions of the business kinds only. */
export interface MaintainerDecisionsReply { decisions: MaintainerDecision[]; now: number }
/** POST /maintainer/decisions/:id/ack — the session of the one who decides it (business kinds: the approver,
 *  or the maintainer while there is none); stops the repeated alert, closes nothing. */
/** POST /maintainer/decisions/:id/evidence — the collector's own token; adds evidence to an open decision
 *  of the business kinds, nothing else. A check sent again replaces the earlier result of the same name.
 *  The recommendation is this field and never anything read out of the evidence. */
export interface MaintainerEvidencePost { evidence: MaintainerEvidence[]; recommendation: MaintainerDecision["recommendation"] }

export const decisionId = (kind: MaintainerDecisionKind, subject: string | null, ref: string) =>
  `${kind}:${subject ?? ""}:${ref}`.toLowerCase();
