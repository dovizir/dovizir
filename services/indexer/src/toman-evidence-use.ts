/**
 * One use per receipt and per tracking number, over every toman flow.
 *
 * Who paid proves it with its receipt: the customer in a purchase, the payer in
 * a sale or a part of a large order, the sender of a handover. The other side's
 * bank shows that same number, so it (or a helper) can type it first, in any
 * record of its own. So a payer is barred only by
 *  - a use the chain saw: that payment was marked sent (the escrow refuses its
 *    hash a second time anyway);
 *  - its own other records, until that deal ends unpaid: nobody proves two
 *    payments with one receipt, nor with a payment it received.
 * What others only wrote down never bars it. Who only says it received or sent
 * back toman is barred by any other record.
 *
 * The hash columns are UNIQUE. A record that did not bar the new one holds its
 * hash aside: "<something>:" before it, out of the uniqueness, still readable.
 */
import type { DB } from "./db.js";
import { heldAsEvidence } from "./toman-store.js";

const lc = (a: string) => a.toLowerCase();
const table = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** Records that hold `hash` in a receipts table `r`, also aside. */
const HOLDS = "(r.receipt_hash = ? OR r.code_hash = ? OR r.receipt_hash LIKE ? OR r.code_hash LIKE ?)";
const holds = (hash: string) => [hash, hash, `%:${hash}`, `%:${hash}`];

/** A stored hash as it was given. */
export const plainHash = <T extends string = string>(v: unknown): T | null => (typeof v === "string" ? (v.replace(/^.*:/, "") as T) : null);

/** Everybody else's record of these hashes in `name` makes room (after {evidenceBarred} let the new one pass). `own`: the rowid that keeps them. */
export function stepAside(db: DB, name: "toman_receipts" | "toman_order_receipts" | "toman_handovers", hashes: string[], own: number | null): void {
  for (const c of ["receipt_hash", "code_hash"])
    for (const h of hashes) db.prepare(`UPDATE ${name} SET ${c} = 'r' || rowid || ':' || ${c} WHERE ${c} = ? AND rowid IS NOT ?`).run(h, own);
}

/** What the hash is for: the record itself never counts against it. */
export type EvidenceFor = { purchase: string; by: "customer" | "representative" | "back" } | { sale: string } | { order: string; idx: number } | { handover: true };

/** The deal ended and nobody paid: its receipt is free again. */
const unpaid = (state: unknown) => state === "expired" || state === "returned" || state === "cancelled" || state === "declined";

/** `payer`: the one proving its own payment (null: not a payer). */
export function evidenceBarred(db: DB, hash: string, self: EvidenceFor, payer: string | null): boolean {
  if (heldAsEvidence(db, hash)) return true;
  const me = payer === null ? null : lc(payer);
  type X = Record<string, string | number | null>;

  for (const x of db
    .prepare(`SELECT r.sale, s.rep, s.sent_at, s.state FROM toman_receipts r LEFT JOIN toman_sales s ON s.id = r.sale WHERE ${HOLDS}`)
    .all(...holds(hash)) as X[]) {
    if ("sale" in self && x.sale === self.sale) continue;
    if (me === null || x.sent_at !== null || (x.rep === me && !unpaid(x.state))) return true;
  }

  for (const x of db
    .prepare(
      `SELECT r.purchase, r.by, p.customer, p.rep, p.state, p.paid_at FROM toman_purchase_receipts r LEFT JOIN toman_purchases p ON p.id = r.purchase
       WHERE ${HOLDS}`,
    )
    .all(...holds(hash)) as X[]) {
    if ("purchase" in self && x.purchase === self.purchase) {
      // Both sides of one purchase may hold the same slip. A transfer sent back is another transfer.
      if (x.by === self.by || self.by === "customer" || (self.by === "representative" && x.by === "customer")) continue;
      return true;
    }
    if (x.by === "customer") {
      if (x.paid_at !== null || (!unpaid(x.state) && (me === null || x.customer === me)) || (x.state === "done" && x.rep === me)) return true;
    } else if (me === null) return true;
    else if (x.rep === me || (x.customer === me && (x.by === "back" || x.state === "done"))) return true;
  }

  if (table(db, "toman_handovers"))
    for (const x of db.prepare(`SELECT r.from_rep FROM toman_handovers r WHERE ${HOLDS}`).all(...holds(hash)) as X[]) if (me === null || x.from_rep === me) return true;

  if (table(db, "toman_order_receipts"))
    for (const x of db
      .prepare(
        `SELECT r.order_id, r.idx, o.sent_at, q.state, CASE WHEN q.direction = 'buy' THEN q.customer ELSE o.rep END AS payer FROM toman_order_receipts r
         LEFT JOIN toman_order_parts o ON o.order_id = r.order_id AND o.idx = r.idx LEFT JOIN toman_orders q ON q.id = r.order_id
         WHERE ${HOLDS}`,
      )
      .all(...holds(hash)) as X[]) {
      if ("order" in self && x.order_id === self.order && x.idx === self.idx) continue;
      if (me === null || x.sent_at !== null || (x.payer === me && !unpaid(x.state))) return true;
    }
  return false;
}
