/**
 * Flow 1, a customer sells hawala at a representative (the QR sale): the
 * records behind the deal routes (toman-sale-routes.ts).
 *
 *   asking    the representative decides (5 minutes, an app setting)
 *   accepted  the customer confirms with a fingerprint: hawala into TomanEscrow
 *   funded    linked to the escrow deal; the representative has the escrow's
 *             15 minutes to pay and mark the toman sent
 *   sent      the customer checks the bank's SMS and confirms
 *   done      every part confirmed and paid out; the ledger has the payment
 *   declined | expired | returned | disputed
 *
 * The escrow is the truth for anything on chain: a sale moves past "accepted"
 * only from what the chain says (toman-escrow-chain.ts), never from a party's
 * word. Everything here is synchronous (a check-then-write never awaits).
 *
 * Kept encrypted (toman-crypto.ts): the card (in toman_deals), the receipt
 * image and the tracking code. Stored as a keyed hash: the tracking code (one
 * fixed server key, so the same code is the same hash in every deal, and a
 * short code cannot be guessed from its hash — the escrow doc's rule).
 */
import { createHmac, randomBytes } from "node:crypto";
import { keccak256, toHex } from "viem";
import type { DB } from "./db.js";
import { NoDataKey, open, seal, type DataKey } from "./toman-crypto.js";
import type { TomanSettings } from "./toman-settings.js";
import { appendPayment, heldAsEvidence, releaseReservation, setDealStatus, type Deployment } from "./toman-store.js";
import type { PartState } from "./toman-escrow-chain.js";

export type SaleState = "asking" | "accepted" | "funded" | "sent" | "done" | "declined" | "expired" | "returned" | "disputed";
export type SaleMethod = "card" | "pol";
export const OPEN_STATES: readonly SaleState[] = ["asking", "accepted", "funded", "sent", "disputed"];

/** The customer's time to confirm (fund) once a sale is accepted. */
export const FUND_WINDOW_S = 10 * 60;

export interface SalePart {
  id: number;
  usdt: bigint;
  /** Paid to the representative (its own toman); else to the sarraf. */
  toRep: boolean;
  /** As the escrow said at the last sync. */
  state?: PartState;
}

export interface Sale {
  id: string;
  customer: string;
  rep: string;
  sarraf: string;
  method: SaleMethod;
  usdt: bigint;
  toman: bigint;
  rate: bigint;
  /** Toman from the sarraf's toman (S) and from the representative's own (O): S + O = toman. */
  sarrafToman: bigint;
  ownToman: bigint;
  toSarrafUsdt: bigint;
  toRepUsdt: bigint;
  account: string;
  reservation: string | null;
  auto: boolean;
  state: SaleState;
  answerBy: number | null;
  fundBy: number | null;
  escrowId: bigint | null;
  escrowBlock: number | null;
  parts: SalePart[];
  payBy: number | null;
  sentAt: number | null;
  doneAt: number | null;
  ledgerDone: boolean;
  createdAt: number;
  updatedAt: number;
}

export function initSaleSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_sales (
      id             TEXT PRIMARY KEY,   -- = toman_deals.id
      customer       TEXT NOT NULL,
      rep            TEXT NOT NULL,
      sarraf         TEXT NOT NULL,
      method         TEXT NOT NULL,
      usdt           TEXT NOT NULL,
      toman          TEXT NOT NULL,
      rate           TEXT NOT NULL,
      sarraf_toman   TEXT NOT NULL,
      own_toman      TEXT NOT NULL,
      to_sarraf_usdt TEXT NOT NULL,
      to_rep_usdt    TEXT NOT NULL,
      account        TEXT NOT NULL,
      reservation    TEXT,
      auto           INTEGER NOT NULL,
      state          TEXT NOT NULL,
      answer_by      INTEGER,
      fund_by        INTEGER,
      escrow_id      TEXT UNIQUE,
      escrow_block   INTEGER,
      parts          TEXT NOT NULL DEFAULT '[]',
      pay_by         INTEGER,
      sent_at        INTEGER,
      done_at        INTEGER,
      ledger_done    INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS toman_sales_by_customer ON toman_sales (customer, created_at);
    CREATE INDEX IF NOT EXISTS toman_sales_by_rep ON toman_sales (rep, created_at);
    CREATE INDEX IF NOT EXISTS toman_sales_by_sarraf ON toman_sales (sarraf, created_at);
    CREATE INDEX IF NOT EXISTS toman_sales_by_state ON toman_sales (state);
    -- The code a representative's printed QR carries: opaque, never an address.
    CREATE TABLE IF NOT EXISTS toman_rep_codes (
      rep        TEXT PRIMARY KEY,
      code       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    -- One receipt per sale (flow 1 is one payment). Image and code encrypted;
    -- the hashes are what goes on chain, each usable once.
    CREATE TABLE IF NOT EXISTS toman_receipts (
      sale         TEXT PRIMARY KEY,
      mime         TEXT NOT NULL,
      image_blob   TEXT NOT NULL,      -- AES-GCM base64 image; AAD "receipt|<sale>"
      receipt_hash TEXT NOT NULL UNIQUE,
      code_hash    TEXT NOT NULL UNIQUE,
      code_label   TEXT NOT NULL,
      code_blob    TEXT NOT NULL,      -- AES-GCM code; AAD "code|<sale>"
      created_at   INTEGER NOT NULL
    );
  `);
}

type Row = Record<string, unknown>;
const lc = (a: string) => a.toLowerCase();
const nint = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const rowToSale = (x: Row): Sale => ({
  id: x.id as string,
  customer: x.customer as string,
  rep: x.rep as string,
  sarraf: x.sarraf as string,
  method: x.method as SaleMethod,
  usdt: BigInt(x.usdt as string),
  toman: BigInt(x.toman as string),
  rate: BigInt(x.rate as string),
  sarrafToman: BigInt(x.sarraf_toman as string),
  ownToman: BigInt(x.own_toman as string),
  toSarrafUsdt: BigInt(x.to_sarraf_usdt as string),
  toRepUsdt: BigInt(x.to_rep_usdt as string),
  account: x.account as string,
  reservation: (x.reservation as string | null) ?? null,
  auto: x.auto === 1,
  state: x.state as SaleState,
  answerBy: nint(x.answer_by),
  fundBy: nint(x.fund_by),
  escrowId: x.escrow_id === null || x.escrow_id === undefined ? null : BigInt(x.escrow_id as string),
  escrowBlock: nint(x.escrow_block),
  parts: (JSON.parse(x.parts as string) as { id: number; usdt: string; toRep: boolean; state?: PartState }[]).map((p) => ({
    id: p.id,
    usdt: BigInt(p.usdt),
    toRep: p.toRep,
    ...(p.state ? { state: p.state } : {}),
  })),
  payBy: nint(x.pay_by),
  sentAt: nint(x.sent_at),
  doneAt: nint(x.done_at),
  ledgerDone: x.ledger_done === 1,
  createdAt: x.created_at as number,
  updatedAt: x.updated_at as number,
});

export function getSale(db: DB, id: string): Sale | undefined {
  const x = db.prepare("SELECT * FROM toman_sales WHERE id = ?").get(id) as Row | undefined;
  return x && rowToSale(x);
}

/** Every sale `who` is a party to (customer, representative or sarraf), newest first. */
export function salesOf(db: DB, who: string, limit = 50): Sale[] {
  const w = lc(who);
  return (
    db
      .prepare("SELECT * FROM toman_sales WHERE customer = ? OR rep = ? OR sarraf = ? ORDER BY created_at DESC, id LIMIT ?")
      .all(w, w, w, limit) as Row[]
  ).map(rowToSale);
}

/** Sales the chain still has to move (linked to the escrow, not finished). */
export function linkedOpenSales(db: DB): Sale[] {
  return (db.prepare("SELECT * FROM toman_sales WHERE escrow_id IS NOT NULL AND (state IN ('funded','sent','disputed') OR (state = 'returned' AND parts LIKE '%\"state\":\"waiting\"%'))").all() as Row[]).map(rowToSale);
}

/** Accepted sales of `customer` for this much that no deal is linked to: the one still open first, then the newest. */
const UNFUNDED = "customer = ? AND usdt = ? AND escrow_id IS NULL AND (state = 'accepted' OR (state = 'expired' AND answer_by IS NULL))";
export const hasUnfundedSale = (db: DB, customer: string, usdt: bigint): boolean =>
  !!db.prepare(`SELECT 1 FROM toman_sales WHERE ${UNFUNDED}`).get(lc(customer), usdt.toString());
/** Those made since `since`, newest first. */
export function unfundedSales(db: DB, customer: string, usdt: bigint, since: number): Sale[] {
  return (db.prepare(`SELECT * FROM toman_sales WHERE ${UNFUNDED} AND created_at >= ? ORDER BY created_at DESC`).all(lc(customer), usdt.toString(), since) as Row[]).map(rowToSale);
}

export function saleByEscrowId(db: DB, escrowId: bigint): Sale | undefined {
  const x = db.prepare("SELECT * FROM toman_sales WHERE escrow_id = ?").get(escrowId.toString()) as Row | undefined;
  return x && rowToSale(x);
}

export type NewSale = Omit<Sale, "escrowId" | "escrowBlock" | "parts" | "payBy" | "sentAt" | "doneAt" | "ledgerDone" | "updatedAt">;

export function insertSale(db: DB, s: NewSale): void {
  db.prepare(
    `INSERT INTO toman_sales (id, customer, rep, sarraf, method, usdt, toman, rate, sarraf_toman, own_toman, to_sarraf_usdt, to_rep_usdt,
       account, reservation, auto, state, answer_by, fund_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.id,
    lc(s.customer),
    lc(s.rep),
    lc(s.sarraf),
    s.method,
    s.usdt.toString(),
    s.toman.toString(),
    s.rate.toString(),
    s.sarrafToman.toString(),
    s.ownToman.toString(),
    s.toSarrafUsdt.toString(),
    s.toRepUsdt.toString(),
    s.account,
    s.reservation,
    s.auto ? 1 : 0,
    s.state,
    s.answerBy,
    s.fundBy,
    s.createdAt,
    s.createdAt,
  );
}

const COLS: Record<string, string> = {
  state: "state",
  answerBy: "answer_by",
  fundBy: "fund_by",
  reservation: "reservation",
  escrowBlock: "escrow_block",
  payBy: "pay_by",
  sentAt: "sent_at",
  doneAt: "done_at",
};

export function updateSale(
  db: DB,
  id: string,
  p: Partial<Pick<Sale, "state" | "answerBy" | "fundBy" | "reservation" | "escrowBlock" | "payBy" | "sentAt" | "doneAt">> & {
    escrowId?: bigint;
    parts?: SalePart[];
  },
  now: number,
): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(COLS)) {
    if (k in p) sets.push(`${col} = ?`), vals.push((p as Record<string, unknown>)[k] ?? null);
  }
  if (p.escrowId !== undefined) sets.push("escrow_id = ?"), vals.push(p.escrowId.toString());
  if (p.parts !== undefined) sets.push("parts = ?"), vals.push(JSON.stringify(p.parts.map((x) => ({ id: x.id, usdt: x.usdt.toString(), toRep: x.toRep, state: x.state }))));
  if (!sets.length) return;
  db.prepare(`UPDATE toman_sales SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...vals, now, id);
}

/** Toman → the USDT it buys at `rate` toman per USDT (6dp, rounded down). */
export const usdtForToman = (toman: bigint, rate: bigint) => (rate > 0n ? (toman * 1_000_000n) / rate : 0n);
/** USDT (6dp) → whole toman at `rate` (rounded down: the customer is never promised a fraction). */
export const tomanForUsdt = (usdt: bigint, rate: bigint) => (usdt * rate) / 1_000_000n;

/**
 * Who gets the hawala: the sarraf for the part paid from its toman, the
 * representative for its own (at the customer's rate). Rounded so the parts
 * add up to the whole: the sarraf's share is rounded down.
 */
export function splitHawala(usdt: bigint, toman: bigint, sarrafToman: bigint): { toSarraf: bigint; toRep: bigint } {
  if (toman <= 0n || sarrafToman >= toman) return { toSarraf: usdt, toRep: 0n };
  if (sarrafToman <= 0n) return { toSarraf: 0n, toRep: usdt };
  const toSarraf = (usdt * sarrafToman) / toman;
  return { toSarraf, toRep: usdt - toSarraf };
}

// ------------------------------------------------------------------ QR codes

export function repCode(db: DB, rep: string, now: number): string {
  const x = db.prepare("SELECT code FROM toman_rep_codes WHERE rep = ?").get(lc(rep)) as { code: string } | undefined;
  if (x) return x.code;
  const code = randomBytes(12).toString("base64url");
  db.prepare("INSERT INTO toman_rep_codes (rep, code, created_at) VALUES (?, ?, ?)").run(lc(rep), code, now);
  return code;
}

export function repOfCode(db: DB, code: string): string | undefined {
  return (db.prepare("SELECT rep FROM toman_rep_codes WHERE code = ?").get(code) as { rep: string } | undefined)?.rep;
}

/** The code from what a scanner read: the printed link, or the bare code. */
export function codeFromScan(text: string): string | null {
  const t = text.trim();
  let c = t;
  try {
    const u = new URL(t);
    c = u.searchParams.get("rep") ?? "";
  } catch {
    /* not a link: the bare code */
  }
  return /^[A-Za-z0-9_-]{8,40}$/.test(c) ? c : null;
}

// ------------------------------------------------------------------ receipts

/** Tracking numbers as typed or read: any digit script, spaces and dashes dropped, letters upper-case. */
export function normalizeCode(code: string): string {
  return code
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\s\-_/.]/g, "")
    .toUpperCase();
}

/**
 * The fixed secret key tracking codes are hashed with, derived from the data
 * key (one secret to keep; a new data key would also make old cards and names
 * unreadable, so it is never rotated in place).
 */
function codeKey(key: DataKey | null): Buffer {
  if (!key) throw new NoDataKey();
  return createHmac("sha256", key.bytes).update("dovizir toman tracking-code key v1").digest();
}

/** bytes32 for the escrow: HMAC-SHA256 under the fixed key, so equal codes give equal hashes everywhere. */
export function codeHashOf(key: DataKey | null, code: string): `0x${string}` {
  return `0x${createHmac("sha256", codeKey(key)).update(normalizeCode(code), "utf8").digest("hex")}`;
}

const MAGIC: Record<string, (b: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};
export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;

/** A data URL of a png/jpeg/webp image that really is one, or null. */
export function parseImage(dataUrl: string): { mime: string; bytes: Buffer } | null {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) return null;
  const bytes = Buffer.from(m[2]!, "base64");
  if (bytes.length === 0 || bytes.length > MAX_RECEIPT_BYTES || !MAGIC[m[1]!]!(bytes)) return null;
  // A small file can declare a huge picture (a decompression bomb for whoever
  // draws it: the evidence PDF does). Unknown or oversized dimensions: refused.
  const size = imageSize(m[1]!, bytes);
  if (!size || size.w < 1 || size.h < 1 || size.w > MAX_IMAGE_SIDE || size.h > MAX_IMAGE_SIDE || size.w * size.h > MAX_IMAGE_PIXELS) return null;
  return { mime: m[1]!, bytes };
}

export const MAX_IMAGE_SIDE = 8000;
export const MAX_IMAGE_PIXELS = 40_000_000;

/** The pixel size a PNG, JPEG or WebP declares (its header), or null if it cannot be read. */
export function imageSize(mime: string, b: Buffer): { w: number; h: number } | null {
  try {
    if (mime === "image/png") return b.length >= 24 && b.toString("latin1", 12, 16) === "IHDR" ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : null;
    if (mime === "image/jpeg") {
      for (let i = 2; i + 9 < b.length; ) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1]!;
        if (marker === 0xff) { i++; continue; }
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
        const len = b.readUInt16BE(i + 2);
        if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
        if (marker === 0xda || len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
    if (mime === "image/webp") {
      const kind = b.toString("latin1", 12, 16);
      if (kind === "VP8 " && b.length >= 30) return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
      if (kind === "VP8L" && b.length >= 25) { const v = b.readUInt32LE(21); return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }; }
      if (kind === "VP8X" && b.length >= 30) return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

export const receiptHashOf = (bytes: Buffer) => keccak256(toHex(bytes));

export interface ReceiptRow {
  mime: string;
  receiptHash: string;
  codeHash: string;
  codeLabel: string;
}

/**
 * Keep the receipt for `sale` (replacing one not yet sent on chain, e.g. a
 * fingerprint the representative cancelled). "used" if the image or the code
 * belongs to another sale.
 */
/** Evidence one of flow 2's receipts or a handover already uses (one use in the whole system). */
function usedElsewhere(db: DB, hash: string): boolean {
  if (heldAsEvidence(db, hash)) return true;
  for (const t of ["toman_purchase_receipts", "toman_handovers", "toman_order_receipts"]) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) continue;
    if (db.prepare(`SELECT 1 FROM ${t} WHERE receipt_hash = ? OR code_hash = ?`).get(hash, hash)) return true;
  }
  return false;
}

export function storeReceipt(
  db: DB,
  key: DataKey | null,
  sale: string,
  r: { mime: string; bytes: Buffer; code: string; codeLabel: string },
  now: number,
): { ok: true; receiptHash: string; codeHash: string } | { ok: false } {
  const receiptHash = receiptHashOf(r.bytes);
  const codeHash = codeHashOf(key, r.code);
  return db.transaction(() => {
    const clash = db
      .prepare("SELECT sale FROM toman_receipts WHERE (receipt_hash = ? OR code_hash = ?) AND sale <> ?")
      .get(receiptHash, codeHash, sale) as { sale: string } | undefined;
    if (clash || usedElsewhere(db, receiptHash) || usedElsewhere(db, codeHash)) return { ok: false as const };
    db.prepare(
      `INSERT INTO toman_receipts (sale, mime, image_blob, receipt_hash, code_hash, code_label, code_blob, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sale) DO UPDATE SET mime = excluded.mime, image_blob = excluded.image_blob, receipt_hash = excluded.receipt_hash,
         code_hash = excluded.code_hash, code_label = excluded.code_label, code_blob = excluded.code_blob, created_at = excluded.created_at`,
    ).run(
      sale,
      r.mime,
      seal(key, r.bytes.toString("base64"), `receipt|${sale}`),
      receiptHash,
      codeHash,
      r.codeLabel,
      seal(key, normalizeCode(r.code), `code|${sale}`),
      now,
    );
    return { ok: true as const, receiptHash, codeHash };
  })();
}

export function receiptOf(db: DB, sale: string): ReceiptRow | undefined {
  const x = db.prepare("SELECT mime, receipt_hash, code_hash, code_label FROM toman_receipts WHERE sale = ?").get(sale) as Row | undefined;
  return x && { mime: x.mime as string, receiptHash: x.receipt_hash as string, codeHash: x.code_hash as string, codeLabel: x.code_label as string };
}

/** The decrypted code (null: none, or it does not open). Callers decide who sees it. */
export function receiptCode(db: DB, key: DataKey | null, sale: string): string | null {
  const x = db.prepare("SELECT code_blob FROM toman_receipts WHERE sale = ?").get(sale) as { code_blob: string } | undefined;
  return x ? open(key, x.code_blob, `code|${sale}`) : null;
}

export function receiptImage(db: DB, key: DataKey | null, sale: string): { mime: string; bytes: Buffer } | null {
  const x = db.prepare("SELECT mime, image_blob FROM toman_receipts WHERE sale = ?").get(sale) as { mime: string; image_blob: string } | undefined;
  if (!x) return null;
  const b64 = open(key, x.image_blob, `receipt|${sale}`);
  return b64 === null ? null : { mime: x.mime, bytes: Buffer.from(b64, "base64") };
}

/** Receipts of deals that ended `receiptMonths` ago (a deal in dispute has not ended). */
export function purgeReceipts(db: DB, settings: TomanSettings, now: number, avgMonth: number): number {
  const before = now - settings.receiptMonths * avgMonth;
  return db
    .prepare(
      `DELETE FROM toman_receipts WHERE sale IN (SELECT id FROM toman_deals WHERE status IN ('ended','cancelled') AND ended_at <= ?)`,
    )
    .run(before).changes;
}

// ------------------------------------------------------------------ ending

/** A sale that ends without toman moving: the reservation goes, the deal does not count toward the 7 days. */
export function endWithoutPayment(db: DB, s: Sale, state: "declined" | "expired" | "returned", now: number): void {
  db.transaction(() => {
    if (s.reservation) releaseReservation(db, s.reservation, now);
    updateSale(db, s.id, { state, doneAt: now }, now);
    setDealStatus(db, s.id, "cancelled", now);
  })();
}

/**
 * The customer confirmed and the escrow paid out: the payment goes into the
 * representative's ledger (the sarraf's part only: the representative's own
 * toman is not the sarraf's debt and earns no commission), with its commission
 * and the bank fee the sarraf repays, as one batch both sides co-sign.
 * The WHOLE payment still uses the paying account's bank limits: the own part
 * through the sale itself (toman-store.ts saleUsageOf, from sent_at), the
 * sarraf's part through the ledger's "pay" entry. Idempotent.
 */
/**
 * Book the representative's payment of the sarraf's toman and end the sale.
 * `paidToman`: a divided sale books only the share of the sarraf's toman the
 * division (a judge's, or both sides') says arrived; default all of it.
 */
export function completeSale(db: DB, d: Deployment, settings: TomanSettings, s: Sale, now: number, paidToman?: bigint): void {
  db.transaction(() => {
    const fresh = getSale(db, s.id)!;
    if (fresh.ledgerDone) return;
    const amount = paidToman ?? fresh.sarrafToman;
    if (amount > 0n)
      appendPayment(db, d, settings, fresh.rep, fresh.rep, { kind: "pay", amount, account: fresh.account, method: fresh.method, ref: `sale:${fresh.id}` }, now);
    if (fresh.reservation) releaseReservation(db, fresh.reservation, now);
    db.prepare("UPDATE toman_sales SET ledger_done = 1, state = 'done', done_at = ?, sent_at = COALESCE(sent_at, ?), updated_at = ? WHERE id = ?").run(now, now, now, s.id);
    setDealStatus(db, s.id, "ended", now);
  })();
}

/** Push a reservation's end out (an accepted sale's toman stays reserved while it is on its way). */
export function extendReservation(db: DB, id: string, until: number): void {
  db.prepare("UPDATE toman_reservations SET expires_at = ? WHERE id = ? AND released_at IS NULL").run(until, id);
}
