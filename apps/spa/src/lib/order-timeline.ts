/**
 * The customer's view of a remote cash-in/out ("ramp") order: which steps it
 * has passed, who acts next, what the customer must do now, and which actions
 * the indexer will accept from the customer in this state.
 *
 * Pure, so it is unit-tested (order-timeline.test.ts). The action table
 * mirrors services/indexer/src/ramp.ts (ON_RAMP / OFF_RAMP) and the customer
 * guards in ramp-routes.ts:
 *   - on-ramp: the customer uploads the fiat receipt (QUOTED → FIAT_CLAIMED);
 *   - off-ramp: the customer reports the IOU send (QUOTED → IOU_SENT);
 *   - REJECT is the customer's from OPEN / QUOTED / FIAT_CLAIMED, but NOT from
 *     IOU_SENT (since #65 only the desk may abort once the IOU is on-chain);
 *   - accepting a quote happens on the RFQ, before there is an order.
 */
import type { RampDirection } from "@dovizir/sdk";
import type { OrderRecord, OrderStatus } from "./ramp";

export type Actor = "you" | "desk" | "none";

export type CustomerAction =
  | "accept"
  | "uploadReceipt"
  | "sendIou"
  | "reportIou"
  | "cancel"
  | "reject"
  | "viewReceipt";

/** What the customer is told to do (or wait for) right now. */
export type NextHint =
  | "waitQuote"
  | "acceptQuote"
  | "quoteExpired"
  | "waitBank"
  | "payAndUpload"
  | "waitConfirm"
  | "sendIou"
  | "waitPayout"
  | "settledIn"
  | "settledOut"
  | "rejected";

export type StepKey =
  | "requested"
  | "quoted"
  | "accepted"
  | "bankShared"
  | "fiatPaid"
  | "iouSent"
  | "paidOut"
  | "settled"
  | "rejected";

export type StepState = "done" | "current" | "upcoming" | "failed";

export interface TimelineStep {
  key: StepKey;
  state: StepState;
  /** Who performs this step. */
  actor: Actor;
  /** Unix seconds when known (the indexer keeps createdAt/updatedAt only). */
  at?: number;
}

/** An RFQ the customer filed that has not (yet) become an order. */
export interface RfqEntry {
  id: string;
  direction: RampDirection;
  status: "pending" | "quoted";
  createdAt: number;
  /** Firm-quote expiry, when the quote is known. */
  validUntil?: number;
  quoteCreatedAt?: number;
}

export const FINAL_STATUSES: ReadonlySet<OrderStatus> = new Set(["SETTLED", "REJECTED"]);

export function isFinal(status: OrderStatus): boolean {
  return FINAL_STATUSES.has(status);
}

type OrderLike = Pick<
  OrderRecord,
  "direction" | "status" | "sarrafBank" | "receiptId" | "redeemTx" | "issueTx" | "payBy" | "createdAt" | "updatedAt"
>;

const clock = () => Math.floor(Date.now() / 1000);

/** Accepted, but not paid in time: the price no longer holds. */
export function orderExpired(o: Pick<OrderRecord, "status" | "payBy">, nowSec: number): boolean {
  return o.status === "QUOTED" && o.payBy !== undefined && o.payBy <= nowSec;
}

/** As ORDER_LATE_SECONDS in ramp-routes.ts: an upload after `payBy` is still taken this long. */
const UPLOAD_LATE_SECONDS = 600;

/** The actions the indexer accepts from the CUSTOMER for this order. */
export function orderActions(o: OrderLike, nowSec = clock()): CustomerAction[] {
  const out: CustomerAction[] = [];
  const s = o.status;
  const expired = orderExpired(o, nowSec);
  if (o.direction === "on-ramp") {
    // Upload needs the desk's bank details first (the customer pays there).
    // Who paid in time can still upload for a moment after the price ended.
    const late = expired && nowSec >= (o.payBy ?? 0) + UPLOAD_LATE_SECONDS;
    if (s === "QUOTED" && o.sarrafBank && !late) out.push("uploadReceipt");
    if (s === "OPEN" || s === "QUOTED") out.push("cancel");
    if (s === "FIAT_CLAIMED") out.push("reject");
  } else {
    // Too late to send, but a hawala sent in time can still be reported.
    if (s === "QUOTED") out.push(expired ? "reportIou" : "sendIou");
    if (s === "OPEN" || s === "QUOTED") out.push("cancel");
    // IOU_SENT: no customer reject (#65) — only the desk may abort.
  }
  if (o.receiptId) out.push("viewReceipt");
  return out;
}

export function rfqActions(r: RfqEntry, nowSec: number): CustomerAction[] {
  return r.status === "quoted" && r.validUntil !== undefined && r.validUntil > nowSec ? ["accept"] : [];
}

export function orderNext(o: OrderLike, nowSec = clock()): { actor: Actor; hint: NextHint } {
  if (orderExpired(o, nowSec)) return { actor: "none", hint: "quoteExpired" };
  switch (o.status) {
    case "SETTLED":
      return { actor: "none", hint: o.direction === "on-ramp" ? "settledIn" : "settledOut" };
    case "REJECTED":
      return { actor: "none", hint: "rejected" };
    case "FIAT_CLAIMED":
      return { actor: "desk", hint: "waitConfirm" };
    case "IOU_SENT":
      return { actor: "desk", hint: "waitPayout" };
    default: // OPEN / QUOTED
      if (o.direction === "off-ramp") return { actor: "you", hint: "sendIou" };
      return o.sarrafBank ? { actor: "you", hint: "payAndUpload" } : { actor: "desk", hint: "waitBank" };
  }
}

export function rfqNext(r: RfqEntry, nowSec: number): { actor: Actor; hint: NextHint } {
  if (r.status === "pending") return { actor: "desk", hint: "waitQuote" };
  if (r.validUntil !== undefined && r.validUntil <= nowSec) return { actor: "none", hint: "quoteExpired" };
  return { actor: "you", hint: "acceptQuote" };
}

/** Mark the first not-done step current (or failed, when rejected). */
function finish(steps: Omit<TimelineStep, "state">[], doneFlags: boolean[], rejectedAt?: number): TimelineStep[] {
  const out: TimelineStep[] = [];
  let currentSet = false;
  steps.forEach((s, i) => {
    if (doneFlags[i]) out.push({ ...s, state: "done" });
    else if (rejectedAt !== undefined) {
      // Steps after a rejection never happen: drop them, close with the rejection.
    } else if (!currentSet) {
      out.push({ ...s, state: "current", at: undefined });
      currentSet = true;
    } else out.push({ ...s, state: "upcoming", at: undefined });
  });
  if (rejectedAt !== undefined) out.push({ key: "rejected", actor: "none", state: "failed", at: rejectedAt });
  return out;
}

/** The vertical timeline for an order, oldest step first. */
export function orderTimeline(o: OrderLike): TimelineStep[] {
  const settled = o.status === "SETTLED";
  const rejected = o.status === "REJECTED";
  const final = settled || rejected ? o.updatedAt : undefined;
  if (o.direction === "on-ramp") {
    const fiatPaid = !!o.receiptId || o.status === "FIAT_CLAIMED" || settled;
    const bank = !!o.sarrafBank || fiatPaid;
    const steps: Omit<TimelineStep, "state">[] = [
      { key: "accepted", actor: "you", at: o.createdAt },
      { key: "bankShared", actor: "desk" },
      { key: "fiatPaid", actor: "you", at: o.status === "FIAT_CLAIMED" ? o.updatedAt : undefined },
      { key: "settled", actor: "desk", at: settled ? o.updatedAt : undefined },
    ];
    return finish(steps, [true, bank, fiatPaid, settled], rejected ? final : undefined);
  }
  const iouSent = !!o.redeemTx || o.status === "IOU_SENT" || settled;
  const steps: Omit<TimelineStep, "state">[] = [
    { key: "accepted", actor: "you", at: o.createdAt },
    { key: "iouSent", actor: "you", at: o.status === "IOU_SENT" ? o.updatedAt : undefined },
    { key: "paidOut", actor: "desk", at: settled ? o.updatedAt : undefined },
  ];
  return finish(steps, [true, iouSent, settled], rejected ? final : undefined);
}

export function rfqTimeline(r: RfqEntry, nowSec: number): TimelineStep[] {
  const quoted = r.status === "quoted";
  const expired = quoted && r.validUntil !== undefined && r.validUntil <= nowSec;
  const steps: TimelineStep[] = [
    { key: "requested", actor: "you", state: "done", at: r.createdAt },
    { key: "quoted", actor: "desk", state: quoted ? "done" : "current", at: quoted ? r.quoteCreatedAt : undefined },
    { key: "accepted", actor: "you", state: expired ? "failed" : quoted ? "current" : "upcoming", at: expired ? r.validUntil : undefined },
  ];
  return steps;
}

/** A coarse "how long ago": the unit and count for i18n. */
export function ageParts(thenSec: number, nowSec: number): { unit: "now" | "min" | "hour" | "day"; n: number } {
  const d = Math.max(0, nowSec - thenSec);
  if (d < 60) return { unit: "now", n: 0 };
  if (d < 3600) return { unit: "min", n: Math.floor(d / 60) };
  if (d < 86400) return { unit: "hour", n: Math.floor(d / 3600) };
  return { unit: "day", n: Math.floor(d / 86400) };
}

/** True when a ramp error is the indexer refusing the read session. */
export function isUnauthorized(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 401;
}
