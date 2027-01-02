/**
 * One use per receipt and per tracking number, over every toman flow.
 *
 * Who paid proves it with its receipt: the customer in a purchase, the
 * payer in a sale or a part of a large order. The other side's bank
 * shows that same number, so it (or a helper) can type it first, in any record
 * of its own. So a payer is barred only by
 *  - a use the chain saw: that payment was marked sent (the escrow refuses its
 *    hash a second time anyway);
 *  - its own other records: nobody proves two payments with one receipt.
 * What others only wrote down never bars it. Everybody else (who received, sent
 * back or handed over toman) is barred by any other record.
 */
import type { DB } from "./db.js";
import { heldAsEvidence } from "./toman-store.js";

const lc = (a: string) => a.toLowerCase();
const table = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** What the hash is for: the record itself never counts against it. */
export type EvidenceFor = { purchase: string; by: "customer" | "representative" | "back" } | { sale: string } | { order: string; idx: number } | { handover: true };

/** `payer`: the one proving its own payment (null: not a payer). */
export function evidenceBarred(db: DB, hash: string, self: EvidenceFor, payer: string | null): boolean {
  if (heldAsEvidence(db, hash)) return true;
  const me = payer === null ? null : lc(payer);
  type X = Record<string, string | number | null>;

  for (const x of db
    .prepare("SELECT r.sale, s.rep, s.sent_at FROM toman_receipts r LEFT JOIN toman_sales s ON s.id = r.sale WHERE r.receipt_hash = ? OR r.code_hash = ?")
    .all(hash, hash) as X[]) {
    if ("sale" in self && x.sale === self.sale) continue;
    if (me === null || x.sent_at !== null || x.rep === me) return true;
  }

  // A hash "aside" has the other record's name and ":" before it (toman-purchases.ts).
  const aside = `%:${hash}`;
  for (const x of db
    .prepare(
      `SELECT r.purchase, r.by, p.customer, p.rep, p.state, p.paid_at FROM toman_purchase_receipts r LEFT JOIN toman_purchases p ON p.id = r.purchase
       WHERE r.receipt_hash = ? OR r.code_hash = ? OR r.receipt_hash LIKE ? OR r.code_hash LIKE ?`,
    )
    .all(hash, hash, aside, aside) as X[]) {
    if ("purchase" in self && x.purchase === self.purchase) {
      // Both sides of one purchase may hold the same slip. A transfer sent back is another transfer.
      if (x.by === self.by || self.by === "customer" || (self.by === "representative" && x.by === "customer")) continue;
      return true;
    }
    if (x.by === "customer") {
      // A purchase that ended unpaid gives its receipt back.
      const live = x.state === "held" || x.state === "sent" || x.state === "disputed" || x.state === "done";
      if (x.paid_at !== null || (live && (me === null || x.customer === me))) return true;
    } else if (me === null) return true;
    else if (x.rep === me || (x.customer === me && (x.by === "back" || x.state === "done"))) return true;
  }

  if (table(db, "toman_handovers"))
    for (const x of db.prepare("SELECT from_rep FROM toman_handovers WHERE receipt_hash = ? OR code_hash = ?").all(hash, hash) as X[]) if (me === null || x.from_rep === me) return true;

  if (table(db, "toman_order_receipts"))
    for (const x of db
      .prepare(
        `SELECT r.order_id, r.idx, o.sent_at, CASE WHEN q.direction = 'buy' THEN q.customer ELSE o.rep END AS payer FROM toman_order_receipts r
         LEFT JOIN toman_order_parts o ON o.order_id = r.order_id AND o.idx = r.idx LEFT JOIN toman_orders q ON q.id = r.order_id
         WHERE r.receipt_hash = ? OR r.code_hash = ?`,
      )
      .all(hash, hash) as X[]) {
      if ("order" in self && x.order_id === self.order && x.idx === self.idx) continue;
      if (me === null || x.sent_at !== null || x.payer === me) return true;
    }
  return false;
}
