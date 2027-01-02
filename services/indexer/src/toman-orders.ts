/**
 * Flows 3 and 4, large orders (a customer sells or buys up to the largest
 * toman deal with its own sarraf, paid in several bank transfers): the records
 * behind the order routes (toman-order-routes.ts).
 *
 *   asking    the customer asked for a price (and gave the شبا, or the accounts it pays from)
 *   quoted    the sarraf gave a firm rate, a promised finish time and the split into parts;
 *             flow 3: the customer accepts by sending the hawala into TomanEscrow,
 *             flow 4: the sarraf puts its own hawala in (the firm price is that)
 *   funded    linked to the escrow deal; each part is paid, marked sent, confirmed
 *             (flow 3: each representative first accepts its part within 30 minutes;
 *             a declined part goes back to the sarraf to give to someone else)
 *   done      every part closed: paid, given back, or divided
 *   returned  every part given back (nothing moved)
 *   cancelled | expired | declined
 *
 * As for the QR sale, the escrow is the truth for anything on chain: an order
 * moves past "quoted" only from the funding transaction's own events, and its
 * parts only from what the escrow says. Everything here is synchronous.
 *
 * Kept encrypted (toman-crypto.ts): the customer's شبا / paying accounts, each
 * part's receipt image and tracking code. Tracking codes are also kept as the
 * fixed-key hash, so one code serves one payment in every flow.
 */
import type { DB } from "./db.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import type { TomanSettings } from "./toman-settings.js";
import type { Method, Role } from "./toman-split.js";
import type { PartState } from "./toman-escrow-chain.js";
import { appendPayment, heldAsEvidence, setDealStatus, type Deployment } from "./toman-store.js";
import { codeHashOf, normalizeCode, receiptHashOf } from "./toman-sales.js";

export type OrderDirection = "sell" | "buy";
export type OrderState = "asking" | "quoted" | "funded" | "done" | "returned" | "cancelled" | "expired" | "declined";
export const OPEN_ORDER: readonly OrderState[] = ["asking", "quoted", "funded"];
/** A representative's answer to a part of a large sale (flow 4 parts need none). */
export type Offer = "offered" | "accepted" | "declined" | "none";

/** The customer's time to accept a firm price (flow 3), or the sarraf's to fund it (flow 4). */
export const QUOTE_WINDOW_S = 15 * 60;
/** How long a request for a price waits for the sarraf. */
export const ASK_WINDOW_S = 24 * 3600;
/** The escrow's MAX_PARTS. */
export const MAX_ORDER_PARTS = 12;
/** The escrow's MAX_FINISH, less a margin for the funding to land. */
export const MAX_FINISH_S = 7 * 86_400 - 30 * 60;

export interface CustomerAccount {
  /** IR + 24 digits. */
  sheba?: string;
  /** 16 digits. */
  card?: string;
  /** The name on it, as the customer gave it. */
  holder: string;
  /** The bank (from the number), for the per-person-per-bank limits. */
  bank: string;
}

export interface Order {
  id: string;
  customer: string;
  sarraf: string;
  direction: OrderDirection;
  usdt: bigint;
  state: OrderState;
  rate: bigint | null;
  toman: bigint | null;
  finishBy: number | null;
  quotedAt: number | null;
  quoteUntil: number | null;
  askUntil: number;
  escrowId: bigint | null;
  escrowBlock: number | null;
  payBy: number | null;
  doneAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface OrderPart {
  orderId: string;
  /** The escrow's part id. */
  idx: number;
  direction: OrderDirection;
  rep: string;
  role: Role;
  method: Method;
  toman: bigint;
  usdt: bigint;
  /** Flow 3: the representative's paying account. Flow 4: the customer's account ("c0", "c1"). */
  fromAccount: string;
  /** Flow 3: the customer's ("sheba"). Flow 4: the representative's receiving account. */
  toAccount: string;
  /** Unix seconds: the day this transfer is planned for. */
  payOn: number;
  arrivesAt: number;
  offer: Offer;
  answerBy: number | null;
  /** Representatives who declined this part (they get it no more). */
  declinedBy: string[];
  chain: PartState;
  paid: boolean;
  toPayee: bigint;
  sentAt: number | null;
  closed: boolean;
  booked: boolean;
}

export function initOrderSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_orders (
      id           TEXT PRIMARY KEY,   -- = toman_deals.id
      customer     TEXT NOT NULL,
      sarraf       TEXT NOT NULL,
      direction    TEXT NOT NULL,
      usdt         TEXT NOT NULL,
      state        TEXT NOT NULL,
      rate         TEXT,
      toman        TEXT,
      finish_by    INTEGER,
      quoted_at    INTEGER,
      quote_until  INTEGER,
      ask_until    INTEGER NOT NULL,
      escrow_id    TEXT UNIQUE,
      escrow_block INTEGER,
      pay_by       INTEGER,
      account_blob TEXT,               -- AES-GCM {accounts}; AAD "order|<id>"
      pending      TEXT,               -- a reassignment the sarraf is sending (JSON)
      late         INTEGER NOT NULL DEFAULT 0, -- funded after its price lapsed (or was declined/cancelled): only given back
      done_at      INTEGER,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS toman_orders_by_customer ON toman_orders (customer, created_at);
    CREATE INDEX IF NOT EXISTS toman_orders_by_sarraf ON toman_orders (sarraf, created_at);
    CREATE INDEX IF NOT EXISTS toman_orders_by_state ON toman_orders (state);
    CREATE TABLE IF NOT EXISTS toman_order_parts (
      order_id     TEXT NOT NULL,
      idx          INTEGER NOT NULL,
      direction    TEXT NOT NULL,
      rep          TEXT NOT NULL,
      role         TEXT NOT NULL,
      method       TEXT NOT NULL,
      toman        TEXT NOT NULL,
      usdt         TEXT NOT NULL,
      from_account TEXT NOT NULL,
      to_account   TEXT NOT NULL,
      pay_on       INTEGER NOT NULL,
      arrives_at   INTEGER NOT NULL,
      offer        TEXT NOT NULL,
      answer_by    INTEGER,
      declined_by  TEXT NOT NULL DEFAULT '[]',
      chain        TEXT NOT NULL DEFAULT 'waiting',
      paid         INTEGER NOT NULL DEFAULT 0,
      to_payee     TEXT NOT NULL DEFAULT '0',
      sent_at      INTEGER,
      closed       INTEGER NOT NULL DEFAULT 0,
      booked       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (order_id, idx)
    );
    CREATE INDEX IF NOT EXISTS toman_order_parts_by_rep ON toman_order_parts (rep);
    -- One receipt per part, from its payer (the representative in flow 3, the customer in flow 4).
    CREATE TABLE IF NOT EXISTS toman_order_receipts (
      order_id     TEXT NOT NULL,
      idx          INTEGER NOT NULL,
      mime         TEXT,
      image_blob   TEXT,               -- AES-GCM base64 image; AAD "oreceipt|<order>|<idx>"
      receipt_hash TEXT NOT NULL UNIQUE,
      code_hash    TEXT NOT NULL UNIQUE,
      code_label   TEXT NOT NULL,
      code_blob    TEXT,               -- AES-GCM code; AAD "ocode|<order>|<idx>"
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (order_id, idx)
    );
  `);
}

type Row = Record<string, unknown>;
const lc = (a: string) => a.toLowerCase();
const nint = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const nbig = (v: unknown) => (v === null || v === undefined ? null : BigInt(v as string));

const rowToOrder = (x: Row): Order => ({
  id: x.id as string,
  customer: x.customer as string,
  sarraf: x.sarraf as string,
  direction: x.direction as OrderDirection,
  usdt: BigInt(x.usdt as string),
  state: x.state as OrderState,
  rate: nbig(x.rate),
  toman: nbig(x.toman),
  finishBy: nint(x.finish_by),
  quotedAt: nint(x.quoted_at),
  quoteUntil: nint(x.quote_until),
  askUntil: x.ask_until as number,
  escrowId: nbig(x.escrow_id),
  escrowBlock: nint(x.escrow_block),
  payBy: nint(x.pay_by),
  doneAt: nint(x.done_at),
  createdAt: x.created_at as number,
  updatedAt: x.updated_at as number,
});

const rowToPart = (x: Row): OrderPart => ({
  orderId: x.order_id as string,
  idx: x.idx as number,
  direction: x.direction as OrderDirection,
  rep: x.rep as string,
  role: x.role as Role,
  method: x.method as Method,
  toman: BigInt(x.toman as string),
  usdt: BigInt(x.usdt as string),
  fromAccount: x.from_account as string,
  toAccount: x.to_account as string,
  payOn: x.pay_on as number,
  arrivesAt: x.arrives_at as number,
  offer: x.offer as Offer,
  answerBy: nint(x.answer_by),
  declinedBy: JSON.parse(x.declined_by as string) as string[],
  chain: x.chain as PartState,
  paid: x.paid === 1,
  toPayee: BigInt(x.to_payee as string),
  sentAt: nint(x.sent_at),
  closed: x.closed === 1,
  booked: x.booked === 1,
});

export function getOrder(db: DB, id: string): Order | undefined {
  const x = db.prepare("SELECT * FROM toman_orders WHERE id = ?").get(id) as Row | undefined;
  return x && rowToOrder(x);
}

export function orderByEscrowId(db: DB, escrowId: bigint): Order | undefined {
  const x = db.prepare("SELECT * FROM toman_orders WHERE escrow_id = ?").get(escrowId.toString()) as Row | undefined;
  return x && rowToOrder(x);
}

/** Orders `who` is a party to: the customer, the sarraf, or a representative with a part in it. */
export function ordersOf(db: DB, who: string, limit = 50): Order[] {
  const w = lc(who);
  return (
    db
      .prepare(
        `SELECT * FROM toman_orders WHERE customer = ? OR sarraf = ? OR id IN (SELECT order_id FROM toman_order_parts WHERE rep = ?)
         ORDER BY created_at DESC, id LIMIT ?`,
      )
      .all(w, w, w, limit) as Row[]
  ).map(rowToOrder);
}

export function openOrderOf(db: DB, customer: string): Order | undefined {
  const x = db
    .prepare("SELECT * FROM toman_orders WHERE customer = ? AND state IN ('asking','quoted','funded') ORDER BY created_at DESC LIMIT 1")
    .get(lc(customer)) as Row | undefined;
  return x && rowToOrder(x);
}

/** Priced orders whose hawala comes from `funder`, for this much, that no deal is linked to: the one still open first, then the newest. */
const UNFUNDED = `((direction = 'sell' AND customer = ?) OR (direction = 'buy' AND sarraf = ?)) AND usdt = ? AND escrow_id IS NULL
  AND quoted_at IS NOT NULL AND state IN ('quoted','expired','cancelled','declined')`;
export const hasUnfundedOrder = (db: DB, funder: string, usdt: bigint): boolean =>
  !!db.prepare(`SELECT 1 FROM toman_orders WHERE ${UNFUNDED}`).get(lc(funder), lc(funder), usdt.toString());
/** Those of `customer` quoted since `since`, newest first. */
export function unfundedOrders(db: DB, funder: string, customer: string, usdt: bigint, since: number): Order[] {
  return (
    db.prepare(`SELECT * FROM toman_orders WHERE ${UNFUNDED} AND customer = ? AND quoted_at >= ? ORDER BY created_at DESC`).all(lc(funder), lc(funder), usdt.toString(), lc(customer), since) as Row[]
  ).map(rowToOrder);
}

export function linkedOpenOrders(db: DB): Order[] {
  return (db.prepare("SELECT * FROM toman_orders WHERE escrow_id IS NOT NULL AND state = 'funded'").all() as Row[]).map(rowToOrder);
}

const accountsAad = (id: string) => `order|${id}`;

export function insertOrder(
  db: DB,
  key: DataKey | null,
  o: Pick<Order, "id" | "customer" | "sarraf" | "direction" | "usdt" | "createdAt"> & { accounts: CustomerAccount[] },
): void {
  db.prepare(
    `INSERT INTO toman_orders (id, customer, sarraf, direction, usdt, state, ask_until, account_blob, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'asking', ?, ?, ?, ?)`,
  ).run(o.id, lc(o.customer), lc(o.sarraf), o.direction, o.usdt.toString(), o.createdAt + ASK_WINDOW_S, seal(key, JSON.stringify({ accounts: o.accounts }), accountsAad(o.id)), o.createdAt, o.createdAt);
}

/** The customer's accounts, decrypted (null: gone or does not open). Callers release one only to the part's other side. */
export function orderAccounts(db: DB, key: DataKey | null, id: string): CustomerAccount[] | null {
  const x = db.prepare("SELECT account_blob FROM toman_orders WHERE id = ?").get(id) as { account_blob: string | null } | undefined;
  if (!x?.account_blob) return null;
  const plain = open(key, x.account_blob, accountsAad(id));
  return plain === null ? null : (JSON.parse(plain) as { accounts: CustomerAccount[] }).accounts;
}

const COLS: Record<string, string> = {
  state: "state",
  finishBy: "finish_by",
  quotedAt: "quoted_at",
  quoteUntil: "quote_until",
  escrowBlock: "escrow_block",
  payBy: "pay_by",
  doneAt: "done_at",
};

export function updateOrder(
  db: DB,
  id: string,
  p: Partial<Pick<Order, "state" | "finishBy" | "quotedAt" | "quoteUntil" | "escrowBlock" | "payBy" | "doneAt">> & { rate?: bigint; toman?: bigint; escrowId?: bigint },
  now: number,
): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(COLS)) if (k in p) sets.push(`${col} = ?`), vals.push((p as Record<string, unknown>)[k] ?? null);
  if (p.rate !== undefined) sets.push("rate = ?"), vals.push(p.rate.toString());
  if (p.toman !== undefined) sets.push("toman = ?"), vals.push(p.toman.toString());
  if (p.escrowId !== undefined) sets.push("escrow_id = ?"), vals.push(p.escrowId.toString());
  if (!sets.length) return;
  db.prepare(`UPDATE toman_orders SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...vals, now, id);
}

// ------------------------------------------------------------------ parts

export function partsOfOrder(db: DB, id: string): OrderPart[] {
  return (db.prepare("SELECT * FROM toman_order_parts WHERE order_id = ? ORDER BY idx").all(id) as Row[]).map(rowToPart);
}

export function getPart(db: DB, id: string, idx: number): OrderPart | undefined {
  const x = db.prepare("SELECT * FROM toman_order_parts WHERE order_id = ? AND idx = ?").get(id, idx) as Row | undefined;
  return x && rowToPart(x);
}

export type NewPart = Pick<OrderPart, "idx" | "rep" | "role" | "method" | "toman" | "usdt" | "fromAccount" | "toAccount" | "payOn" | "arrivesAt" | "offer"> & {
  declinedBy?: string[];
  answerBy?: number | null;
};

/** Replace the order's planned parts (a new quote). */
export function setPlannedParts(db: DB, o: Order, parts: NewPart[]): void {
  db.prepare("DELETE FROM toman_order_parts WHERE order_id = ?").run(o.id);
  for (const p of parts) insertPart(db, o, p);
}

export function insertPart(db: DB, o: Pick<Order, "id" | "direction">, p: NewPart): void {
  db.prepare(
    `INSERT INTO toman_order_parts (order_id, idx, direction, rep, role, method, toman, usdt, from_account, to_account, pay_on, arrives_at, offer, answer_by, declined_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    o.id,
    p.idx,
    o.direction,
    lc(p.rep),
    p.role,
    p.method,
    p.toman.toString(),
    p.usdt.toString(),
    p.fromAccount,
    p.toAccount,
    p.payOn,
    p.arrivesAt,
    p.offer,
    p.answerBy ?? null,
    JSON.stringify(p.declinedBy ?? []),
  );
}

const PCOLS: Record<string, string> = {
  offer: "offer",
  answerBy: "answer_by",
  chain: "chain",
  sentAt: "sent_at",
  payOn: "pay_on",
  arrivesAt: "arrives_at",
  method: "method",
  fromAccount: "from_account",
  toAccount: "to_account",
  role: "role",
};

export function updatePart(
  db: DB,
  id: string,
  idx: number,
  p: Partial<Pick<OrderPart, "offer" | "answerBy" | "chain" | "sentAt" | "payOn" | "arrivesAt" | "method" | "fromAccount" | "toAccount" | "role">> & {
    rep?: string;
    toman?: bigint;
    usdt?: bigint;
    paid?: boolean;
    toPayee?: bigint;
    closed?: boolean;
    declinedBy?: string[];
  },
): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(PCOLS)) if (k in p) sets.push(`${col} = ?`), vals.push((p as Record<string, unknown>)[k] ?? null);
  if (p.rep !== undefined) sets.push("rep = ?"), vals.push(lc(p.rep));
  if (p.toman !== undefined) sets.push("toman = ?"), vals.push(p.toman.toString());
  if (p.usdt !== undefined) sets.push("usdt = ?"), vals.push(p.usdt.toString());
  if (p.paid !== undefined) sets.push("paid = ?"), vals.push(p.paid ? 1 : 0);
  if (p.toPayee !== undefined) sets.push("to_payee = ?"), vals.push(p.toPayee.toString());
  if (p.closed !== undefined) sets.push("closed = ?"), vals.push(p.closed ? 1 : 0);
  if (p.declinedBy !== undefined) sets.push("declined_by = ?"), vals.push(JSON.stringify(p.declinedBy));
  if (!sets.length) return;
  db.prepare(`UPDATE toman_order_parts SET ${sets.join(", ")} WHERE order_id = ? AND idx = ?`).run(...vals, id, idx);
}

/** A reassignment the sarraf's desk is sending: what the escrow should show once it is done. */
export interface Pending {
  /** Unix seconds: made then; replaced if the sarraf asks again. */
  at: number;
  /** The part count the escrow had when this was made. */
  count: number;
  /** The escrow parts it changes: the declined one, and the new ones split off it. */
  parts: { idx: number; rep: string | null; usdt: string; part?: Omit<NewPart, "idx" | "offer" | "usdt" | "toman"> & { toman: string } }[];
  /** The escrow calls, in order (assignPayer / splitPart / returnToOwner), for the sarraf's own app. */
  calls: { fn: "assignPayer" | "splitPart" | "returnToOwner"; args: string[] }[];
}

export function setLate(db: DB, id: string, late: boolean): void {
  db.prepare("UPDATE toman_orders SET late = ? WHERE id = ?").run(late ? 1 : 0, id);
}

export function isLate(db: DB, id: string): boolean {
  return (db.prepare("SELECT late FROM toman_orders WHERE id = ?").get(id) as { late: number } | undefined)?.late === 1;
}

export function getPending(db: DB, id: string): Pending | null {
  const x = db.prepare("SELECT pending FROM toman_orders WHERE id = ?").get(id) as { pending: string | null } | undefined;
  return x?.pending ? (JSON.parse(x.pending) as Pending) : null;
}

export function setPending(db: DB, id: string, p: Pending | null): void {
  db.prepare("UPDATE toman_orders SET pending = ? WHERE id = ?").run(p ? JSON.stringify(p) : null, id);
}

// ------------------------------------------------------------------ amounts

/**
 * The USDT of each part, from its toman: proportional, rounded down, the
 * remainder to the largest part, so the parts add up to the whole exactly.
 */
export function usdtOfParts(usdt: bigint, toman: bigint, parts: bigint[]): bigint[] {
  if (toman <= 0n) return parts.map(() => 0n);
  const out = parts.map((t) => (usdt * t) / toman);
  const rest = usdt - out.reduce((s, x) => s + x, 0n);
  if (out.length) {
    let big = 0;
    parts.forEach((t, i) => (t > parts[big]! ? (big = i) : 0));
    out[big]! += rest;
  }
  return out;
}

// ------------------------------------------------------------------ banks

/** The bank of a شبا (its three-digit bank code) or a card (its first six digits): only to group the per-bank limits. */
const SHEBA_BANKS: Record<string, string> = {
  "017": "melli",
  "015": "sepah",
  "012": "mellat",
  "019": "saderat",
  "018": "tejarat",
  "016": "keshavarzi",
  "014": "maskan",
  "013": "refah",
  "021": "post",
  "054": "parsian",
  "057": "pasargad",
  "056": "saman",
  "055": "eghtesad-novin",
  "059": "sina",
  "053": "karafarin",
  "061": "shahr",
  "066": "dey",
  "062": "ayandeh",
  "058": "sarmayeh",
  "070": "resalat",
  "060": "mehr-iran",
  "020": "tosee-saderat",
  "022": "tosee-taavon",
  "011": "sanat-madan",
  "064": "gardeshgari",
  "069": "iran-zamin",
  "078": "khavarmianeh",
  "052": "ghavamin",
};
const CARD_BANKS: Record<string, string> = {
  "603799": "melli",
  "589210": "sepah",
  "610433": "mellat",
  "991975": "mellat",
  "603769": "saderat",
  "627353": "tejarat",
  "585983": "tejarat",
  "603770": "keshavarzi",
  "639217": "keshavarzi",
  "628023": "maskan",
  "589463": "refah",
  "627760": "post",
  "622106": "parsian",
  "639194": "parsian",
  "627884": "parsian",
  "502229": "pasargad",
  "639347": "pasargad",
  "621986": "saman",
  "627412": "eghtesad-novin",
  "639346": "sina",
  "627488": "karafarin",
  "502910": "karafarin",
  "502806": "shahr",
  "504706": "shahr",
  "502938": "dey",
  "636214": "ayandeh",
  "639607": "sarmayeh",
  "504172": "resalat",
  "606373": "mehr-iran",
  "627648": "tosee-saderat",
  "207177": "tosee-saderat",
  "502908": "tosee-taavon",
  "627961": "sanat-madan",
  "505416": "gardeshgari",
  "505785": "iran-zamin",
  "585947": "khavarmianeh",
  "639599": "ghavamin",
};

export function bankOf(a: { sheba?: string; card?: string }): string {
  if (a.sheba) return SHEBA_BANKS[a.sheba.slice(4, 7)] ?? `sheba-${a.sheba.slice(4, 7)}`;
  if (a.card) return CARD_BANKS[a.card.slice(0, 6)] ?? `card-${a.card.slice(0, 6)}`;
  return "unknown";
}

// ------------------------------------------------------------------ receipts

const imgAad = (o: string, i: number) => `oreceipt|${o}|${i}`;
const codeAad = (o: string, i: number) => `ocode|${o}|${i}`;

/** A hash already serves another payment: a QR sale's, a purchase's, a handover's, or another part's. */
function takenByOtherPart(db: DB, hash: string, order: string, idx: number): boolean {
  if (otherTables(db, hash)) return true;
  return !!db.prepare("SELECT 1 FROM toman_order_receipts WHERE (receipt_hash = ? OR code_hash = ?) AND NOT (order_id = ? AND idx = ?)").get(hash, hash, order, idx);
}

function otherTables(db: DB, hash: string): boolean {
  if (heldAsEvidence(db, hash)) return true;
  if (db.prepare("SELECT 1 FROM toman_receipts WHERE receipt_hash = ? OR code_hash = ?").get(hash, hash)) return true;
  if (db.prepare("SELECT 1 FROM toman_purchase_receipts WHERE receipt_hash = ? OR code_hash = ?").get(hash, hash)) return true;
  const h = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_handovers'").get();
  return !!h && !!db.prepare("SELECT 1 FROM toman_handovers WHERE receipt_hash = ? OR code_hash = ?").get(hash, hash);
}

/** Keep a part's receipt (replacing one not yet on chain). "used": the image or the code serves another payment. */
export function storePartReceipt(
  db: DB,
  key: DataKey | null,
  order: string,
  idx: number,
  r: { mime: string; bytes: Buffer; code: string; codeLabel: string },
  now: number,
): { ok: true; receiptHash: string; codeHash: string } | { ok: false } {
  const receiptHash = receiptHashOf(r.bytes);
  const codeHash = codeHashOf(key, r.code);
  return db.transaction(() => {
    for (const h of [receiptHash, codeHash]) if (takenByOtherPart(db, h, order, idx)) return { ok: false as const };
    db.prepare(
      `INSERT INTO toman_order_receipts (order_id, idx, mime, image_blob, receipt_hash, code_hash, code_label, code_blob, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(order_id, idx) DO UPDATE SET mime = excluded.mime, image_blob = excluded.image_blob, receipt_hash = excluded.receipt_hash,
         code_hash = excluded.code_hash, code_label = excluded.code_label, code_blob = excluded.code_blob, created_at = excluded.created_at`,
    ).run(order, idx, r.mime, seal(key, r.bytes.toString("base64"), imgAad(order, idx)), receiptHash, codeHash, r.codeLabel, seal(key, normalizeCode(r.code), codeAad(order, idx)), now);
    return { ok: true as const, receiptHash, codeHash };
  })();
}

export function partReceipt(db: DB, key: DataKey | null, order: string, idx: number): { codeLabel: string; code: string; hasImage: boolean } | null {
  const x = db.prepare("SELECT code_label, code_blob, image_blob FROM toman_order_receipts WHERE order_id = ? AND idx = ?").get(order, idx) as Row | undefined;
  if (!x) return null;
  const code = x.code_blob ? open(key, x.code_blob as string, codeAad(order, idx)) : null;
  return { codeLabel: x.code_label as string, code: code ?? "", hasImage: typeof x.image_blob === "string" };
}

export function partReceiptImage(db: DB, key: DataKey | null, order: string, idx: number): { mime: string; bytes: Buffer } | null {
  const x = db.prepare("SELECT mime, image_blob FROM toman_order_receipts WHERE order_id = ? AND idx = ?").get(order, idx) as
    | { mime: string | null; image_blob: string | null }
    | undefined;
  if (!x?.image_blob || !x.mime) return null;
  const b64 = open(key, x.image_blob, imgAad(order, idx));
  return b64 === null ? null : { mime: x.mime, bytes: Buffer.from(b64, "base64") };
}

/** Receipts and the customer's accounts of orders that ended `receiptMonths` ago (one in dispute has not ended). */
export function purgeOrders(db: DB, settings: TomanSettings, now: number, avgMonth: number): number {
  const before = now - settings.receiptMonths * avgMonth;
  const ended = `SELECT id FROM toman_orders WHERE state IN ('done','returned','cancelled','expired','declined') AND COALESCE(done_at, updated_at) <= ?`;
  const a = db.prepare(`UPDATE toman_order_receipts SET image_blob = NULL, code_blob = NULL, mime = NULL WHERE (image_blob IS NOT NULL OR code_blob IS NOT NULL) AND order_id IN (${ended})`).run(before).changes;
  const b = db.prepare(`UPDATE toman_orders SET account_blob = NULL WHERE account_blob IS NOT NULL AND id IN (${ended})`).run(before).changes;
  return a + b;
}

// ------------------------------------------------------------------ ending

/** An order that ends without hawala moving: it does not count toward the customer's 7 days. */
export function endOrder(db: DB, o: Order, state: "cancelled" | "expired" | "declined" | "returned", now: number): void {
  db.transaction(() => {
    updateOrder(db, o.id, { state, doneAt: now }, now);
    setPending(db, o.id, null);
    setDealStatus(db, o.id, "cancelled", now);
  })();
}

/**
 * Book a part that moved toman into the representative's ledger, once:
 *  - flow 3, paid out to the sarraf: the representative paid that toman for the
 *    sarraf ("pay", with its commission and the bank fee the sarraf repays),
 *    which both sides co-sign, as for a QR sale;
 *  - flow 4, confirmed by the representative on chain, or paid out after its
 *    three silent days: the toman it received ("receive" + commission), a fact
 *    as for a purchase.
 * `toman` is what really moved (a divided part's share).
 */
export const orderRef = (p: Pick<OrderPart, "orderId" | "idx" | "direction">) => `${p.direction === "sell" ? "orderout" : "orderin"}:${p.orderId}:${p.idx}`;
export function bookPart(db: DB, d: Deployment, settings: TomanSettings, p: OrderPart, toman: bigint, now: number): void {
  db.transaction(() => {
    const fresh = getPart(db, p.orderId, p.idx)!;
    if (fresh.booked) return;
    if (toman > 0n) {
      const ref = orderRef(fresh);
      if (fresh.direction === "sell") appendPayment(db, d, settings, fresh.rep, fresh.rep, { kind: "pay", amount: toman, account: fresh.fromAccount, method: fresh.method, ref }, now);
      else appendPayment(db, d, settings, fresh.rep, fresh.rep, { kind: "receive", amount: toman, account: fresh.toAccount, method: fresh.method, ref }, now);
    }
    db.prepare("UPDATE toman_order_parts SET booked = 1 WHERE order_id = ? AND idx = ?").run(p.orderId, p.idx);
  })();
}
