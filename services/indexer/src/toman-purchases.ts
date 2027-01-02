/**
 * Flow 2, a customer buys hawala at a representative (paid by کارتخوان, bank
 * transfer or cash): the records behind the purchase routes
 * (toman-purchase-routes.ts). It replaces the old "cash at a shop" feature.
 *
 *   requested  the customer asked (after scanning the shop's QR, or the shop
 *              scanned the customer's code); the representative holds the
 *              hawala from its float (5 minutes, an app setting)
 *   held       TomanEscrow.openFromFloat: the hawala is reserved for 15 minutes;
 *              the customer pays, the representative taps "Toman received"
 *   sent       the customer tapped "I paid" (markSent, with the receipt): the
 *              hawala stays reserved; 3 days without an answer count as received
 *              if the customer gave the receipt and its code (not for cash),
 *              else a dispute opens
 *   done       the representative confirmed: the hawala went to the customer and
 *              the representative's debt to the sarraf rose by the toman
 *   declined | cancelled | expired | returned | disputed
 *
 * As for sales, the escrow is the truth for anything on chain: a purchase moves
 * past "requested" only from what the chain says, never from a party's word.
 * Everything here is synchronous (a check-then-write never awaits).
 *
 * Kept encrypted (toman-crypto.ts): receipt images and tracking codes. A
 * tracking code is also kept as the fixed-key hash (toman-sales.ts codeHashOf),
 * so the same code cannot serve two payments, whichever flow it came from.
 */
import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import type { TomanSettings } from "./toman-settings.js";
import { localDayOf } from "./toman-settings.js";
import type { Method } from "./toman-split.js";
import { appendPayment, heldAsEvidence, setDealStatus, type Deployment } from "./toman-store.js";
import type { PartState } from "./toman-escrow-chain.js";
import { codeHashOf, normalizeCode, receiptHashOf } from "./toman-sales.js";

export type PurchaseState = "requested" | "held" | "sent" | "done" | "declined" | "cancelled" | "expired" | "returned" | "disputed";
export type PurchaseWay = "pos" | "transfer" | "cash";
export const OPEN_PURCHASE: readonly PurchaseState[] = ["requested", "held", "sent", "disputed"];
/** States where toman may still come in (they count against the representative's receive room). */
export const INCOMING: readonly PurchaseState[] = ["requested", "held", "sent"];

export interface Purchase {
  id: string;
  customer: string;
  /** Null while the customer's shown code waits for a representative to scan it. */
  rep: string | null;
  sarraf: string | null;
  way: PurchaseWay;
  /** A transfer's bank method (کارت به کارت or پل): its limits, and the receiving account's پل count. */
  transferBy: "card" | "pol" | null;
  usdt: bigint;
  toman: bigint;
  /** The sarraf's sell rate, toman per USDT. */
  rate: bigint;
  /** The representative's account the toman goes into (کارتخوان's account, the transfer's, or where cash is banked). */
  account: string | null;
  trancheId: bigint | null;
  /** The code the customer shows when the representative scans (opaque). */
  pickup: string | null;
  state: PurchaseState;
  answerBy: number | null;
  escrowId: bigint | null;
  escrowBlock: number | null;
  partState: PartState | null;
  payBy: number | null;
  paidAt: number | null;
  doneAt: number | null;
  ledgerDone: boolean;
  /** Recorded by the server from a hold seen on chain that no request asked for (no name, limits or receipt checked). */
  adopted: boolean;
  /** A transfer from another name, sent back by the representative. */
  back: { at: number; account: string; amount: bigint } | null;
  createdAt: number;
  updatedAt: number;
}

export function initPurchaseSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_purchases (
      id           TEXT PRIMARY KEY,   -- = toman_deals.id once a representative is bound
      customer     TEXT NOT NULL,
      rep          TEXT,
      sarraf       TEXT,
      way          TEXT NOT NULL,
      transfer_by  TEXT,
      usdt         TEXT NOT NULL,
      toman        TEXT NOT NULL,
      rate         TEXT NOT NULL,
      account      TEXT,
      tranche      TEXT,
      pickup       TEXT UNIQUE,
      state        TEXT NOT NULL,
      answer_by    INTEGER,
      escrow_id    TEXT UNIQUE,
      escrow_block INTEGER,
      part_state   TEXT,
      pay_by       INTEGER,
      paid_at      INTEGER,
      done_at      INTEGER,
      ledger_done  INTEGER NOT NULL DEFAULT 0,
      back_at      INTEGER,
      back_account TEXT,
      back_amount  TEXT,
      adopted      INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS toman_float_scan (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS toman_purchases_by_customer ON toman_purchases (customer, created_at);
    CREATE INDEX IF NOT EXISTS toman_purchases_by_rep ON toman_purchases (rep, created_at);
    CREATE INDEX IF NOT EXISTS toman_purchases_by_state ON toman_purchases (state);
    -- Up to three per purchase: the customer's "I paid" receipt, the representative's
    -- کارتخوان receipt, and the tracking code of toman sent back. Image and code encrypted.
    CREATE TABLE IF NOT EXISTS toman_purchase_receipts (
      purchase     TEXT NOT NULL,
      by           TEXT NOT NULL,      -- 'customer' | 'representative' | 'back'
      mime         TEXT,
      image_blob   TEXT,               -- AES-GCM base64 image; AAD "preceipt|<purchase>|<by>"
      receipt_hash TEXT UNIQUE,
      code_hash    TEXT UNIQUE,
      code_label   TEXT,
      code_blob    TEXT,               -- AES-GCM code; AAD "pcode|<purchase>|<by>"
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (purchase, by)
    );
    -- Tranches a sarraf set aside for a representative (read from FloatSet events), besides its own.
    CREATE TABLE IF NOT EXISTS toman_float_tranches (
      sarraf   TEXT NOT NULL,
      rep      TEXT NOT NULL,
      tranche  TEXT NOT NULL,
      PRIMARY KEY (sarraf, rep, tranche)
    );
  `);
}

type Row = Record<string, unknown>;
const lc = (a: string) => a.toLowerCase();
const nint = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const nstr = (v: unknown) => (v === null || v === undefined ? null : String(v));

const rowToPurchase = (x: Row): Purchase => ({
  id: x.id as string,
  customer: x.customer as string,
  rep: nstr(x.rep),
  sarraf: nstr(x.sarraf),
  way: x.way as PurchaseWay,
  transferBy: (nstr(x.transfer_by) as "card" | "pol" | null) ?? null,
  usdt: BigInt(x.usdt as string),
  toman: BigInt(x.toman as string),
  rate: BigInt(x.rate as string),
  account: nstr(x.account),
  trancheId: x.tranche === null || x.tranche === undefined ? null : BigInt(x.tranche as string),
  pickup: nstr(x.pickup),
  state: x.state as PurchaseState,
  answerBy: nint(x.answer_by),
  escrowId: x.escrow_id === null || x.escrow_id === undefined ? null : BigInt(x.escrow_id as string),
  escrowBlock: nint(x.escrow_block),
  partState: (nstr(x.part_state) as PartState | null) ?? null,
  payBy: nint(x.pay_by),
  paidAt: nint(x.paid_at),
  doneAt: nint(x.done_at),
  ledgerDone: x.ledger_done === 1,
  adopted: x.adopted === 1,
  back: x.back_at === null || x.back_at === undefined ? null : { at: x.back_at as number, account: x.back_account as string, amount: BigInt(x.back_amount as string) },
  createdAt: x.created_at as number,
  updatedAt: x.updated_at as number,
});

export function getPurchase(db: DB, id: string): Purchase | undefined {
  const x = db.prepare("SELECT * FROM toman_purchases WHERE id = ?").get(id) as Row | undefined;
  return x && rowToPurchase(x);
}

export function purchaseByPickup(db: DB, code: string): Purchase | undefined {
  const x = db.prepare("SELECT * FROM toman_purchases WHERE pickup = ?").get(code) as Row | undefined;
  return x && rowToPurchase(x);
}

export function purchaseByEscrowId(db: DB, escrowId: bigint): Purchase | undefined {
  const x = db.prepare("SELECT * FROM toman_purchases WHERE escrow_id = ?").get(escrowId.toString()) as Row | undefined;
  return x && rowToPurchase(x);
}

/** Every purchase `who` is a party to, newest first. */
export function purchasesOf(db: DB, who: string, limit = 50): Purchase[] {
  const w = lc(who);
  return (
    db.prepare("SELECT * FROM toman_purchases WHERE customer = ? OR rep = ? OR sarraf = ? ORDER BY created_at DESC, id LIMIT ?").all(w, w, w, limit) as Row[]
  ).map(rowToPurchase);
}

/** Purchases the chain still has to move. */
export function linkedOpenPurchases(db: DB): Purchase[] {
  return (db.prepare("SELECT * FROM toman_purchases WHERE escrow_id IS NOT NULL AND state IN ('held','sent','disputed')").all() as Row[]).map(rowToPurchase);
}

export type NewPurchase = Pick<Purchase, "id" | "customer" | "rep" | "sarraf" | "way" | "transferBy" | "usdt" | "toman" | "rate" | "account" | "trancheId" | "pickup" | "state" | "answerBy" | "createdAt">;

export function insertPurchase(db: DB, p: NewPurchase): void {
  db.prepare(
    `INSERT INTO toman_purchases (id, customer, rep, sarraf, way, transfer_by, usdt, toman, rate, account, tranche, pickup, state, answer_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    p.id,
    lc(p.customer),
    p.rep ? lc(p.rep) : null,
    p.sarraf ? lc(p.sarraf) : null,
    p.way,
    p.transferBy,
    p.usdt.toString(),
    p.toman.toString(),
    p.rate.toString(),
    p.account,
    p.trancheId === null ? null : p.trancheId.toString(),
    p.pickup,
    p.state,
    p.answerBy,
    p.createdAt,
    p.createdAt,
  );
}

const COLS: Record<string, string> = {
  state: "state",
  answerBy: "answer_by",
  escrowBlock: "escrow_block",
  partState: "part_state",
  payBy: "pay_by",
  paidAt: "paid_at",
  doneAt: "done_at",
  account: "account",
  pickup: "pickup",
};

export type PurchasePatch = Partial<Pick<Purchase, "state" | "answerBy" | "escrowBlock" | "partState" | "payBy" | "paidAt" | "doneAt" | "account" | "pickup">> & {
  escrowId?: bigint;
  rep?: string;
  sarraf?: string;
  usdt?: bigint;
  toman?: bigint;
  rate?: bigint;
  trancheId?: bigint;
  back?: { at: number; account: string; amount: bigint };
};

export function updatePurchase(db: DB, id: string, p: PurchasePatch, now: number): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(COLS)) if (k in p) sets.push(`${col} = ?`), vals.push((p as Record<string, unknown>)[k] ?? null);
  if (p.escrowId !== undefined) sets.push("escrow_id = ?"), vals.push(p.escrowId.toString());
  if (p.rep !== undefined) sets.push("rep = ?"), vals.push(lc(p.rep));
  if (p.sarraf !== undefined) sets.push("sarraf = ?"), vals.push(lc(p.sarraf));
  if (p.usdt !== undefined) sets.push("usdt = ?"), vals.push(p.usdt.toString());
  if (p.toman !== undefined) sets.push("toman = ?"), vals.push(p.toman.toString());
  if (p.rate !== undefined) sets.push("rate = ?"), vals.push(p.rate.toString());
  if (p.trancheId !== undefined) sets.push("tranche = ?"), vals.push(p.trancheId.toString());
  if (p.back !== undefined) sets.push("back_at = ?, back_account = ?, back_amount = ?"), vals.push(p.back.at, p.back.account, p.back.amount.toString());
  if (!sets.length) return;
  db.prepare(`UPDATE toman_purchases SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...vals, now, id);
}

/** USDT (6dp) → whole toman at the sell rate, rounded UP: the customer pays the full price, never a fraction short. */
export const tomanToPay = (usdt: bigint, rate: bigint) => (usdt * rate + 999_999n) / 1_000_000n;

export const newPickup = () => randomBytes(12).toString("base64url");

/** The code the customer's phone shows, from what a scanner read: the link, or the bare code. */
export function pickupFromScan(text: string): string | null {
  const t = text.trim();
  let c = t;
  try {
    c = new URL(t).searchParams.get("buy") ?? "";
  } catch {
    /* the bare code */
  }
  return /^[A-Za-z0-9_-]{8,40}$/.test(c) ? c : null;
}

// ------------------------------------------------------------------ rules the routes share

/** Toman still coming in to `rep` (open purchases): it counts against the receive room before it lands. */
export function incomingToman(db: DB, rep: string, now: number, except?: string, liveAt: number = now): bigint {
  const rows = db
    .prepare("SELECT id, toman, state, answer_by FROM toman_purchases WHERE rep = ? AND state IN ('requested','held','sent')")
    .all(lc(rep)) as Row[];
  let sum = 0n;
  for (const x of rows) {
    if (x.id === except) continue;
    if (x.state === "requested" && ((x.answer_by as number | null) ?? 0) < now) continue;
    sum += BigInt(x.toman as string);
  }
  return sum + orderIncoming(db, rep, liveAt);
}

/** Toman customers of large purchases (flow 4) are still to pay into `rep`: it counts against the receive room too. */
export function orderIncoming(db: DB, rep: string, now: number): bigint {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_order_parts'").get()) return 0n;
  const rows = db
    .prepare(
      `SELECT p.toman FROM toman_order_parts p JOIN toman_orders o ON o.id = p.order_id
       WHERE p.rep = ? AND p.direction = 'buy' AND p.booked = 0 AND p.closed = 0
         AND (o.state = 'funded' OR (o.state = 'quoted' AND o.quote_until >= ?))`,
    )
    .all(lc(rep), now) as { toman: string }[];
  return rows.reduce((s, x) => s + BigInt(x.toman), 0n);
}

/** USDT of a float promised to requests the representative has not held yet (the chain deducts held ones itself). */
export function floatPromised(db: DB, rep: string, trancheId: bigint, now: number, except?: string): bigint {
  const rows = db
    .prepare("SELECT id, usdt, answer_by FROM toman_purchases WHERE rep = ? AND tranche = ? AND state = 'requested'")
    .all(lc(rep), trancheId.toString()) as Row[];
  let sum = 0n;
  for (const x of rows) if (x.id !== except && ((x.answer_by as number | null) ?? 0) >= now) sum += BigInt(x.usdt as string);
  return sum;
}

/** Toman the customer paid (or is paying) by کارتخوان today: all their cards together are capped by a setting. */
export function posToday(db: DB, settings: TomanSettings, customer: string, now: number, except?: string): bigint {
  const today = localDayOf(now, settings).day;
  const rows = db
    .prepare(
      "SELECT id, toman, created_at, state, answer_by FROM toman_purchases WHERE customer = ? AND way = 'pos' AND state NOT IN ('declined','cancelled','expired','returned') AND created_at > ?",
    )
    .all(lc(customer), now - 2 * 86_400) as Row[];
  let sum = 0n;
  for (const x of rows) {
    if (x.id === except || localDayOf(x.created_at as number, settings).day !== today) continue;
    if (x.state === "requested" && ((x.answer_by as number | null) ?? 0) < now) continue;
    sum += BigInt(x.toman as string);
  }
  return sum;
}

/** Transfers by `method` into `account` today that are not in the ledger yet are counted by purchaseUsageOf. */
export const receiveMethodOf = (p: Pick<Purchase, "way" | "transferBy">): Method | "pos" | "cash" =>
  p.way === "pos" ? "pos" : p.way === "cash" ? "cash" : (p.transferBy ?? "card");

export function floatTranches(db: DB, sarraf: string, rep: string): bigint[] {
  const own = BigInt(sarraf);
  const rows = db.prepare("SELECT tranche FROM toman_float_tranches WHERE sarraf = ? AND rep = ?").all(lc(sarraf), lc(rep)) as { tranche: string }[];
  return [own, ...rows.map((x) => BigInt(x.tranche)).filter((t) => t !== own)];
}

export function rememberFloatTranche(db: DB, sarraf: string, rep: string, tranche: bigint): void {
  db.prepare("INSERT OR IGNORE INTO toman_float_tranches (sarraf, rep, tranche) VALUES (?, ?, ?)").run(lc(sarraf), lc(rep), tranche.toString());
}

// ------------------------------------------------------------------ receipts

export type ReceiptBy = "customer" | "representative" | "back";

const imgAad = (p: string, by: ReceiptBy) => `preceipt|${p}|${by}`;
const codeAad = (p: string, by: ReceiptBy) => `pcode|${p}|${by}`;

/**
 * A hash already serves another payment: a flow-1 receipt, another purchase's, or a handover's.
 *
 * The customer's "I paid" is never barred by what somebody only wrote down: the representative's bank
 * shows it the customer's tracking number, and it could type that number first, here or in another
 * record. So for the customer only a proven use counts (a payment marked on chain, a confirmed purchase
 * or handover); the escrow itself refuses a hash that was used there. And both sides of one purchase
 * may hold the same slip.
 */
export function evidenceTaken(db: DB, hash: string, purchase: string, by: ReceiptBy): boolean {
  if (heldAsEvidence(db, hash)) return true;
  const claim = by === "customer";
  const has = (sql: string, ...x: string[]) => !!db.prepare(`SELECT 1 FROM ${sql}`).get(hash, hash, ...x);
  const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const HASH = "(r.receipt_hash = ? OR r.code_hash = ?)";
  if (has(`toman_receipts r LEFT JOIN toman_sales s ON s.id = r.sale WHERE ${HASH}${claim ? " AND s.sent_at IS NOT NULL" : ""}`)) return true;
  const rows = db
    .prepare(`SELECT r.purchase, r.by, p.state, p.paid_at FROM toman_purchase_receipts r LEFT JOIN toman_purchases p ON p.id = r.purchase WHERE ${HASH}`)
    .all(hash, hash) as { purchase: string; by: ReceiptBy; state: string | null; paid_at: number | null }[];
  for (const r of rows) {
    if (r.purchase === purchase) {
      if (r.by === by || claim || (by === "representative" && r.by === "customer")) continue;
      return true;
    }
    if (!claim || r.by === "back" || r.state === "done" || (r.by === "customer" && r.paid_at !== null)) return true;
  }
  if (table("toman_handovers") && has(`toman_handovers r WHERE ${HASH}${claim ? " AND r.state = 'confirmed'" : ""}`)) return true;
  // A large order's part receipts (toman-orders.ts): every flow shares one use per receipt.
  return (
    table("toman_order_receipts") &&
    has(`toman_order_receipts r LEFT JOIN toman_order_parts o ON o.order_id = r.order_id AND o.idx = r.idx WHERE ${HASH}${claim ? " AND o.sent_at IS NOT NULL" : ""}`)
  );
}

/**
 * The columns are UNIQUE. Where two records may hold one hash, one holds it "aside": out of the
 * uniqueness, still readable. Before the hash: "<purchase>|<by>:" (older rows: "back:").
 */
const aside = (purchase: string, by: ReceiptBy, hash: string) => `${purchase}|${by}:${hash}`;
const hashOf = (v: unknown) => nstr(v)?.replace(/^.*:/, "") ?? null;

export interface PurchaseReceipt {
  by: ReceiptBy;
  hasImage: boolean;
  codeLabel: string | null;
  receiptHash: string | null;
  codeHash: string | null;
}

/**
 * Keep a receipt (an image, a tracking code, or both) for `purchase` from one
 * side, replacing that side's earlier one. "used": the image or the code serves
 * another payment already.
 */
export function storePurchaseReceipt(
  db: DB,
  key: DataKey | null,
  purchase: string,
  by: ReceiptBy,
  r: { image?: { mime: string; bytes: Buffer }; code?: string; codeLabel?: string },
  now: number,
): { ok: true; receiptHash: string | null; codeHash: string | null } | { ok: false } {
  const receiptHash = r.image ? receiptHashOf(r.image.bytes) : null;
  const codeHash = r.code ? codeHashOf(key, r.code) : null;
  return db.transaction(() => {
    for (const h of [receiptHash, codeHash]) if (h && evidenceTaken(db, h, purchase, by)) return { ok: false as const };
    // Every record the check let pass steps aside for the customer's; the representative's own steps aside for the customer's.
    const mine: Record<"receipt_hash" | "code_hash", string | null> = { receipt_hash: receiptHash, code_hash: codeHash };
    for (const c of ["receipt_hash", "code_hash"] as const)
      for (const h of [receiptHash, codeHash]) {
        const other = h && (db.prepare(`SELECT purchase, by FROM toman_purchase_receipts WHERE ${c} = ? AND NOT (purchase = ? AND by = ?)`).get(h, purchase, by) as { purchase: string; by: ReceiptBy } | undefined);
        if (!other) continue;
        if (by === "customer") db.prepare(`UPDATE toman_purchase_receipts SET ${c} = ? WHERE purchase = ? AND by = ?`).run(aside(other.purchase, other.by, h), other.purchase, other.by);
        else if (mine[c] === h) mine[c] = aside(purchase, by, h);
      }
    db.prepare(
      `INSERT INTO toman_purchase_receipts (purchase, by, mime, image_blob, receipt_hash, code_hash, code_label, code_blob, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(purchase, by) DO UPDATE SET mime = excluded.mime, image_blob = excluded.image_blob, receipt_hash = excluded.receipt_hash,
         code_hash = excluded.code_hash, code_label = excluded.code_label, code_blob = excluded.code_blob, created_at = excluded.created_at`,
    ).run(
      purchase,
      by,
      r.image?.mime ?? null,
      r.image ? seal(key, r.image.bytes.toString("base64"), imgAad(purchase, by)) : null,
      mine.receipt_hash,
      mine.code_hash,
      r.code ? (r.codeLabel ?? null) : null,
      r.code ? seal(key, normalizeCode(r.code), codeAad(purchase, by)) : null,
      now,
    );
    return { ok: true as const, receiptHash, codeHash };
  })();
}

export function purchaseReceipts(db: DB, purchase: string): PurchaseReceipt[] {
  return (db.prepare("SELECT by, image_blob, code_label, receipt_hash, code_hash FROM toman_purchase_receipts WHERE purchase = ? ORDER BY created_at").all(purchase) as Row[]).map(
    (x) => ({
      by: x.by as ReceiptBy,
      hasImage: typeof x.image_blob === "string",
      codeLabel: nstr(x.code_label),
      receiptHash: hashOf(x.receipt_hash),
      codeHash: hashOf(x.code_hash),
    }),
  );
}

export function purchaseReceiptCode(db: DB, key: DataKey | null, purchase: string, by: ReceiptBy): string | null {
  const x = db.prepare("SELECT code_blob FROM toman_purchase_receipts WHERE purchase = ? AND by = ?").get(purchase, by) as { code_blob: string | null } | undefined;
  return x?.code_blob ? open(key, x.code_blob, codeAad(purchase, by)) : null;
}

export function purchaseReceiptImage(db: DB, key: DataKey | null, purchase: string, by: ReceiptBy): { mime: string; bytes: Buffer } | null {
  const x = db.prepare("SELECT mime, image_blob FROM toman_purchase_receipts WHERE purchase = ? AND by = ?").get(purchase, by) as
    | { mime: string | null; image_blob: string | null }
    | undefined;
  if (!x?.image_blob || !x.mime) return null;
  const b64 = open(key, x.image_blob, imgAad(purchase, by));
  return b64 === null ? null : { mime: x.mime, bytes: Buffer.from(b64, "base64") };
}

/** Receipts of purchases that ended `receiptMonths` ago (a purchase in dispute has not ended). */
export function purgePurchaseReceipts(db: DB, settings: TomanSettings, now: number, avgMonth: number): number {
  const before = now - settings.receiptMonths * avgMonth;
  return db
    .prepare(
      `UPDATE toman_purchase_receipts SET image_blob = NULL, code_blob = NULL, mime = NULL
       WHERE (image_blob IS NOT NULL OR code_blob IS NOT NULL) AND purchase IN (
         SELECT id FROM toman_purchases WHERE state IN ('done','declined','cancelled','expired','returned') AND COALESCE(done_at, updated_at) <= ?)`,
    )
    .run(before).changes;
}

// ------------------------------------------------------------------ ending

/** A purchase that ends without toman landing: it does not count toward the 7 days. */
export function endPurchase(db: DB, p: Purchase, state: "declined" | "cancelled" | "expired" | "returned", now: number): void {
  db.transaction(() => {
    updatePurchase(db, p.id, { state, doneAt: now }, now);
    if (p.rep) setDealStatus(db, p.id, "cancelled", now);
  })();
}

/**
 * The representative confirmed and the escrow paid the customer: the toman is
 * the sarraf's now, so it goes into the representative's ledger as a receipt
 * into the purchase's account, with the 0.1% commission (and, for کارتخوان, the
 * shop's fee the sarraf repays), as one batch both sides co-sign. Idempotent.
 */
export function completePurchase(db: DB, d: Deployment, settings: TomanSettings, p: Purchase, now: number): void {
  db.transaction(() => {
    const fresh = getPurchase(db, p.id)!;
    if (fresh.ledgerDone || !fresh.rep) return;
    appendPayment(
      db,
      d,
      settings,
      fresh.rep,
      fresh.rep,
      { kind: "receive", amount: p.toman, account: fresh.account ?? "", method: receiveMethodOf(fresh), ref: `purchase:${fresh.id}` },
      now,
    );
    db.prepare("UPDATE toman_purchases SET ledger_done = 1, state = 'done', done_at = ?, updated_at = ? WHERE id = ?").run(now, now, p.id);
    setDealStatus(db, p.id, "ended", now);
  })();
}

// ------------------------------------------------------------------ holds nobody asked for

export function floatScanCursor(db: DB): bigint | null {
  const x = db.prepare("SELECT block FROM toman_float_scan WHERE id = 1").get() as { block: string } | undefined;
  return x ? BigInt(x.block) : null;
}
export function setFloatScanCursor(db: DB, b: bigint): void {
  db.prepare("INSERT INTO toman_float_scan (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(b.toString());
}

/** A hold may be seen this long after its request lapsed. */
const HOLD_LATE_S = 15 * 60;
/** Requests the hold `x` can belong to: the same people, amount and way, and not long over. */
export function unheldRequests(db: DB, x: { sarraf: string; customer: string; floatRep: string; amount: bigint; cash?: boolean }, now: number): Purchase[] {
  return (
    db
      .prepare(
        `SELECT * FROM toman_purchases WHERE customer = ? AND rep = ? AND sarraf = ? AND usdt = ? AND escrow_id IS NULL
           AND (state = 'requested' OR (state = 'expired' AND COALESCE(done_at, updated_at) >= ?))`,
      )
      .all(lc(x.customer), lc(x.floatRep), lc(x.sarraf), x.amount.toString(), now - HOLD_LATE_S) as Row[]
  )
    .map(rowToPurchase)
    .filter((p) => x.cash === undefined || x.cash === (p.way === "cash"));
}

/**
 * A float deal on chain that no purchase links (the representative held the
 * float without a request, or before linking it): recorded as a held cash
 * purchase at the sarraf's sell rate, so when it is paid the toman is booked
 * like any other. A later link by its own request takes it over.
 */
export function adoptFloatDeal(
  db: DB,
  x: { dealId: bigint; sarraf: string; customer: string; floatRep: string; trancheId: bigint; amount: bigint; cash?: boolean; payBy: number; block: number },
  rate: bigint,
  account: string | null,
  now: number,
): string | null {
  if (db.prepare("SELECT 1 FROM toman_purchases WHERE escrow_id = ?").get(x.dealId.toString())) return null;
  const id = `float-${x.dealId}`;
  db.prepare(
    `INSERT OR IGNORE INTO toman_purchases (id, customer, rep, sarraf, way, transfer_by, usdt, toman, rate, account, tranche, state,
       escrow_id, escrow_block, part_state, pay_by, adopted, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'held', ?, ?, 'waiting', ?, 1, ?, ?)`,
  ).run(id, lc(x.customer), lc(x.floatRep), lc(x.sarraf), x.cash === false ? "transfer" : "cash", x.amount.toString(), tomanToPay(x.amount, rate).toString(), rate.toString(), account, x.trancheId.toString(),
    x.dealId.toString(), x.block, x.payBy, now, now);
  return id;
}
