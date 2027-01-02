import { describe, expect, it } from "vitest";
import {
  ageParts,
  isFinal,
  isUnauthorized,
  orderActions,
  orderExpired,
  orderNext,
  orderTimeline,
  rfqActions,
  rfqNext,
  rfqTimeline,
} from "./order-timeline";
import { RampError, type OrderRecord } from "./ramp";

const base = { createdAt: 1000, updatedAt: 2000 } as const;
function on(status: OrderRecord["status"], extra: Partial<OrderRecord> = {}) {
  return { ...base, direction: "on-ramp" as const, status, ...extra };
}
function off(status: OrderRecord["status"], extra: Partial<OrderRecord> = {}) {
  return { ...base, direction: "off-ramp" as const, status, ...extra };
}
const states = (o: Parameters<typeof orderTimeline>[0]) => orderTimeline(o).map((s) => `${s.key}:${s.state}`);

describe("orderActions mirrors the indexer's customer-allowed transitions", () => {
  it("on-ramp QUOTED without bank details: cancel only", () => {
    expect(orderActions(on("QUOTED"))).toEqual(["cancel"]);
  });
  it("on-ramp QUOTED with bank details: upload receipt or cancel", () => {
    expect(orderActions(on("QUOTED", { sarrafBank: "6037…" }))).toEqual(["uploadReceipt", "cancel"]);
  });
  it("on-ramp FIAT_CLAIMED: the customer may still reject, and view the receipt", () => {
    expect(orderActions(on("FIAT_CLAIMED", { sarrafBank: "x", receiptId: "r1" }))).toEqual(["reject", "viewReceipt"]);
  });
  it("off-ramp QUOTED: send the IOU or cancel", () => {
    expect(orderActions(off("QUOTED"))).toEqual(["sendIou", "cancel"]);
  });
  it("off-ramp IOU_SENT: no customer reject (#65)", () => {
    expect(orderActions(off("IOU_SENT", { redeemTx: "0xabc" }))).toEqual([]);
  });
  it("OPEN can be cancelled in both directions", () => {
    expect(orderActions(on("OPEN"))).toEqual(["cancel"]);
    expect(orderActions(off("OPEN"))).toEqual(["cancel"]);
  });
  it("final orders offer only the receipt", () => {
    expect(orderActions(on("SETTLED", { receiptId: "r" }))).toEqual(["viewReceipt"]);
    expect(orderActions(off("SETTLED", { receiptId: "r" }))).toEqual(["viewReceipt"]);
    expect(orderActions(off("REJECTED"))).toEqual([]);
  });
});

describe("an accepted price ends at payBy", () => {
  const bank = { sarrafBank: "b", payBy: 100 };
  it("offers the payment before the deadline, not after it", () => {
    expect(orderActions(on("QUOTED", bank), 99)).toEqual(["uploadReceipt", "cancel"]);
    // Paid in time, uploaded a little late: the indexer still takes it.
    expect(orderNext(on("QUOTED", bank), 100)).toEqual({ actor: "none", hint: "quoteExpired" });
    expect(orderActions(on("QUOTED", bank), 699)).toEqual(["uploadReceipt", "cancel"]);
    expect(orderActions(on("QUOTED", bank), 700)).toEqual(["cancel"]);
    expect(orderActions(off("QUOTED", bank), 99)).toEqual(["sendIou", "cancel"]);
    expect(orderActions(off("QUOTED", bank), 100)).toEqual(["reportIou", "cancel"]);
    expect(orderNext(off("QUOTED", bank), 100)).toEqual({ actor: "none", hint: "quoteExpired" });
  });
  it("only an unpaid order can end", () => {
    expect(orderExpired(on("FIAT_CLAIMED", bank), 100)).toBe(false);
    expect(orderNext(off("IOU_SENT", bank), 100)).toEqual({ actor: "desk", hint: "waitPayout" });
  });
});

describe("orderNext", () => {
  it("names who acts next", () => {
    expect(orderNext(on("QUOTED"))).toEqual({ actor: "desk", hint: "waitBank" });
    expect(orderNext(on("QUOTED", { sarrafBank: "b" }))).toEqual({ actor: "you", hint: "payAndUpload" });
    expect(orderNext(on("FIAT_CLAIMED"))).toEqual({ actor: "desk", hint: "waitConfirm" });
    expect(orderNext(off("QUOTED"))).toEqual({ actor: "you", hint: "sendIou" });
    expect(orderNext(off("IOU_SENT"))).toEqual({ actor: "desk", hint: "waitPayout" });
    expect(orderNext(on("SETTLED"))).toEqual({ actor: "none", hint: "settledIn" });
    expect(orderNext(off("SETTLED"))).toEqual({ actor: "none", hint: "settledOut" });
    expect(orderNext(off("REJECTED"))).toEqual({ actor: "none", hint: "rejected" });
  });
});

describe("orderTimeline", () => {
  it("on-ramp waiting for bank details", () => {
    expect(states(on("QUOTED"))).toEqual(["accepted:done", "bankShared:current", "fiatPaid:upcoming", "settled:upcoming"]);
  });
  it("on-ramp with bank details: paying is current", () => {
    expect(states(on("QUOTED", { sarrafBank: "b" }))).toEqual([
      "accepted:done", "bankShared:done", "fiatPaid:current", "settled:upcoming",
    ]);
  });
  it("on-ramp receipt uploaded, stamped with updatedAt", () => {
    const t = orderTimeline(on("FIAT_CLAIMED", { sarrafBank: "b", receiptId: "r" }));
    expect(t.map((s) => s.state)).toEqual(["done", "done", "done", "current"]);
    expect(t[0].at).toBe(1000);
    expect(t[2].at).toBe(2000);
    expect(t[3].actor).toBe("desk");
  });
  it("on-ramp settled: every step done", () => {
    expect(orderTimeline(on("SETTLED", { sarrafBank: "b", receiptId: "r" })).every((s) => s.state === "done")).toBe(true);
  });
  it("rejected: steps that never happened are dropped, rejection closes it", () => {
    expect(states(on("REJECTED", { sarrafBank: "b" }))).toEqual(["accepted:done", "bankShared:done", "rejected:failed"]);
    expect(orderTimeline(on("REJECTED")).at(-1)!.at).toBe(2000);
  });
  it("off-ramp", () => {
    expect(states(off("QUOTED"))).toEqual(["accepted:done", "iouSent:current", "paidOut:upcoming"]);
    expect(states(off("IOU_SENT", { redeemTx: "0x1" }))).toEqual(["accepted:done", "iouSent:done", "paidOut:current"]);
    expect(states(off("SETTLED", { redeemTx: "0x1" }))).toEqual(["accepted:done", "iouSent:done", "paidOut:done"]);
    expect(states(off("REJECTED", { redeemTx: "0x1" }))).toEqual(["accepted:done", "iouSent:done", "rejected:failed"]);
  });
});

describe("RFQ entries", () => {
  const pending = { id: "q", direction: "on-ramp" as const, status: "pending" as const, createdAt: 10 };
  const quoted = { ...pending, status: "quoted" as const, validUntil: 100, quoteCreatedAt: 20 };
  it("pending: the desk quotes next, nothing to do", () => {
    expect(rfqActions(pending, 50)).toEqual([]);
    expect(rfqNext(pending, 50)).toEqual({ actor: "desk", hint: "waitQuote" });
    expect(rfqTimeline(pending, 50).map((s) => s.state)).toEqual(["done", "current", "upcoming"]);
  });
  it("quoted and live: accept", () => {
    expect(rfqActions(quoted, 50)).toEqual(["accept"]);
    expect(rfqNext(quoted, 50)).toEqual({ actor: "you", hint: "acceptQuote" });
  });
  it("quoted but expired: nothing to accept", () => {
    expect(rfqActions(quoted, 100)).toEqual([]);
    expect(rfqNext(quoted, 100).hint).toBe("quoteExpired");
    expect(rfqTimeline(quoted, 100).at(-1)!.state).toBe("failed");
  });
});

describe("helpers", () => {
  it("isFinal", () => {
    expect(isFinal("SETTLED")).toBe(true);
    expect(isFinal("REJECTED")).toBe(true);
    expect(isFinal("IOU_SENT")).toBe(false);
  });
  it("ageParts", () => {
    expect(ageParts(100, 130)).toEqual({ unit: "now", n: 0 });
    expect(ageParts(0, 600)).toEqual({ unit: "min", n: 10 });
    expect(ageParts(0, 7300)).toEqual({ unit: "hour", n: 2 });
    expect(ageParts(0, 86400 * 3)).toEqual({ unit: "day", n: 3 });
  });
  it("isUnauthorized only for a 401", () => {
    expect(isUnauthorized(new RampError("x", 401))).toBe(true);
    expect(isUnauthorized(new RampError("x", 403))).toBe(false);
    expect(isUnauthorized(new Error("x"))).toBe(false);
  });
});
