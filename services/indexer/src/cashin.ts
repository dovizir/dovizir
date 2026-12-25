/**
 * Shop cash-in: limits, order states, storage and settlement matching
 * (docs/design/shop-cash-in.md). Everything here is synchronous, so a
 * check-then-write never has an await in the middle.
 *
 *   PENDING → CONFIRMED → CASH_RECEIVED → COMPLETED (only from an on-chain transfer)
 *   PENDING|CONFIRMED → CANCELLED | EXPIRED;  CASH_RECEIVED → DISPUTED when overdue
 *   DISPUTED → COMPLETED (the transfer shows) | CANCELLED (the sarraf releases it)
 */
import { createHash } from "node:crypto";
import type { DB } from "./db.js";

export type CashInStatus =
  | "PENDING"
  | "CONFIRMED"
  | "CASH_RECEIVED"
  | "COMPLETED"
  | "CANCELLED"
  | "EXPIRED"
  | "DISPUTED";

/** States that hold a limit reservation and block the customer's next order. */
export const ACTIVE: readonly CashInStatus[] = ["PENDING", "CONFIRMED", "CASH_RECEIVED", "DISPUTED"];
const ACTIVE_SQL = ACTIVE.map((s) => `'${s}'`).join(",");

export const USD = 1_000_000n; // 6dp
export const DAY = 86_400;
export const MONTH = 30 * DAY;
/** An order without cash-received expires after this long. */
export const ORDER_TTL_S = 15 * 60;
/** Cash received but no matching transfer after this long: goes to the sarraf. */
export const SETTLE_TTL_S = 30 * 60;
/** How long a customer may dispute an order that was cancelled or expired after they confirmed it. */
export const LATE_DISPUTE_S = 7 * DAY;
export const MAX_COMMISSION_BPS = 100;
export const MIN_SALE = 1n * USD;

export interface Limits {
  perSale: bigint;
  customerDay: bigint;
  customerMonth: bigint;
  shopDay: bigint;
}

/** Defaults AND hard maxima: configuration can only lower them. */
export const MAX_LIMITS: Limits = {
  perSale: 100n * USD,
  customerDay: 100n * USD,
  customerMonth: 300n * USD,
  shopDay: 500n * USD,
};

/** CASH_IN_*_USD (whole dollars), clamped to the hard maxima; unset or unreadable = the maximum. */
export function loadLimits(env: Record<string, string | undefined>): Limits {
  const one = (v: string | undefined, max: bigint) => {
    if (v === undefined || !/^\d{1,9}$/.test(v.trim())) return max;
    const n = BigInt(v.trim()) * USD;
    return n < max ? n : max;
  };
  return {
    perSale: one(env.CASH_IN_PER_SALE_USD, MAX_LIMITS.perSale),
    customerDay: one(env.CASH_IN_CUSTOMER_DAY_USD, MAX_LIMITS.customerDay),
    customerMonth: one(env.CASH_IN_CUSTOMER_30D_USD, MAX_LIMITS.customerMonth),
    shopDay: one(env.CASH_IN_SHOP_DAY_USD, MAX_LIMITS.shopDay),
  };
}

export const featureOn = (v: string | undefined) => v === "1" || v === "true";

export function initCashInSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cashin_shops (
      shop           TEXT NOT NULL,
      sarraf         TEXT NOT NULL,
      enabled        INTEGER NOT NULL,
      suspended      INTEGER NOT NULL,
      daily_limit    TEXT NOT NULL,
      commission_bps INTEGER NOT NULL,
      signed_until   INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      PRIMARY KEY (shop, sarraf)
    );
    CREATE TABLE IF NOT EXISTS cashin_orders (
      id             TEXT PRIMARY KEY,
      sarraf         TEXT NOT NULL,
      shop           TEXT NOT NULL,
      customer       TEXT,
      amount         TEXT NOT NULL,
      fiat           TEXT NOT NULL,
      sell_rate      TEXT NOT NULL,
      commission_bps INTEGER NOT NULL,
      fiat_amount    TEXT NOT NULL,
      status         TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      expires_at     INTEGER NOT NULL,
      confirmed_at   INTEGER,
      cash_at        INTEGER,
      min_block      INTEGER,
      completed_at   INTEGER,
      settle_tx      TEXT,
      settle_log     INTEGER,
      cancelled_by   TEXT,
      disputed_by    TEXT,
      dispute_reason TEXT,
      resolved_at    INTEGER,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cashin_by_shop ON cashin_orders (shop, status);
    CREATE INDEX IF NOT EXISTS cashin_by_customer ON cashin_orders (customer, status);
    CREATE INDEX IF NOT EXISTS cashin_by_sarraf ON cashin_orders (sarraf, created_at);
    -- One on-chain transfer settles at most one order.
    CREATE UNIQUE INDEX IF NOT EXISTS cashin_settle_once
      ON cashin_orders (settle_tx, settle_log) WHERE settle_tx IS NOT NULL;
  `);
}

export interface ShopConfig {
  shop: string;
  sarraf: string;
  enabled: boolean;
  suspended: boolean;
  dailyLimit: string;
  commissionBps: number;
  updatedAt: number;
}

type Row = Record<string, unknown>;

const rowToShop = (x: Row): ShopConfig => ({
  shop: x.shop as string,
  sarraf: x.sarraf as string,
  enabled: x.enabled === 1,
  suspended: x.suspended === 1,
  dailyLimit: x.daily_limit as string,
  commissionBps: x.commission_bps as number,
  updatedAt: x.updated_at as number,
});

export function getShop(db: DB, shop: string, sarraf: string): ShopConfig | undefined {
  const x = db.prepare("SELECT * FROM cashin_shops WHERE shop = ? AND sarraf = ?").get(shop, sarraf) as Row | undefined;
  return x && rowToShop(x);
}

export function listShops(db: DB, sarraf: string): ShopConfig[] {
  return (db.prepare("SELECT * FROM cashin_shops WHERE sarraf = ? ORDER BY updated_at DESC").all(sarraf) as Row[]).map(rowToShop);
}

/** False (nothing written) if a setting with a later signature is stored: no replayed rollback. */
export function upsertShop(db: DB, s: ShopConfig, signedUntil: number): boolean {
  return (
    db
      .prepare(
        `INSERT INTO cashin_shops (shop, sarraf, enabled, suspended, daily_limit, commission_bps, signed_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(shop, sarraf) DO UPDATE SET enabled=excluded.enabled, suspended=excluded.suspended,
           daily_limit=excluded.daily_limit, commission_bps=excluded.commission_bps,
           signed_until=excluded.signed_until, updated_at=excluded.updated_at
         WHERE excluded.signed_until >= cashin_shops.signed_until`,
      )
      .run(s.shop, s.sarraf, s.enabled ? 1 : 0, s.suspended ? 1 : 0, s.dailyLimit, s.commissionBps, signedUntil, s.updatedAt)
      .changes === 1
  );
}

export interface CashInOrder {
  id: string;
  sarraf: string;
  shop: string;
  customer: string | null;
  amount: string;
  fiat: string;
  sellRate: string;
  commissionBps: number;
  fiatAmount: string;
  status: CashInStatus;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  cashAt: number | null;
  minBlock: number | null;
  completedAt: number | null;
  settleTx: string | null;
  cancelledBy: string | null;
  disputedBy: string | null;
  disputeReason: string | null;
  resolvedAt: number | null;
  /** Four digits both phones show, so cash is taken from the person the order names. */
  matchCode: string | null;
}

export function matchCode(id: string, customer: string): string {
  const n = createHash("sha256").update(`${id}|${customer.toLowerCase()}`).digest().readUInt32BE(0);
  return String(n % 10_000).padStart(4, "0");
}

const rowToOrder = (x: Row): CashInOrder => ({
  id: x.id as string,
  sarraf: x.sarraf as string,
  shop: x.shop as string,
  customer: (x.customer as string | null) ?? null,
  amount: x.amount as string,
  fiat: x.fiat as string,
  sellRate: x.sell_rate as string,
  commissionBps: x.commission_bps as number,
  fiatAmount: x.fiat_amount as string,
  status: x.status as CashInStatus,
  createdAt: x.created_at as number,
  expiresAt: x.expires_at as number,
  confirmedAt: (x.confirmed_at as number | null) ?? null,
  cashAt: (x.cash_at as number | null) ?? null,
  minBlock: (x.min_block as number | null) ?? null,
  completedAt: (x.completed_at as number | null) ?? null,
  settleTx: (x.settle_tx as string | null) ?? null,
  cancelledBy: (x.cancelled_by as string | null) ?? null,
  disputedBy: (x.disputed_by as string | null) ?? null,
  disputeReason: (x.dispute_reason as string | null) ?? null,
  resolvedAt: (x.resolved_at as number | null) ?? null,
  matchCode: x.customer ? matchCode(x.id as string, x.customer as string) : null,
});

export function getCashIn(db: DB, id: string): CashInOrder | undefined {
  const x = db.prepare("SELECT * FROM cashin_orders WHERE id = ?").get(id) as Row | undefined;
  return x && rowToOrder(x);
}

/** Orders where `who` is the shop, the customer or the sarraf. */
export function listCashIns(db: DB, role: "shop" | "customer" | "sarraf", who: string, limit = 500): CashInOrder[] {
  const col = { shop: "shop", customer: "customer", sarraf: "sarraf" }[role];
  // Unfinished first, so an old dispute never falls off the end of the list.
  return (
    db
      .prepare(
        `SELECT * FROM cashin_orders WHERE ${col} = ?
         ORDER BY status IN (${ACTIVE_SQL}) DESC, created_at DESC LIMIT ?`,
      )
      .all(who, limit) as Row[]
  ).map(rowToOrder);
}

/** USDT (6dp) reserved or settled within the window: every unfinished order, plus completions in it. */
export function used(db: DB, by: "shop" | "customer", who: string, window: number, now: number): bigint {
  const rows = db
    .prepare(
      `SELECT amount FROM cashin_orders WHERE ${by === "shop" ? "shop" : "customer"} = ?
       AND (status IN (${ACTIVE_SQL}) OR (status = 'COMPLETED' AND completed_at > ?))`,
    )
    .all(who, now - window) as { amount: string }[];
  return rows.reduce((a, r) => a + BigInt(r.amount), 0n);
}

export function activeOrderOf(db: DB, customer: string, except = ""): CashInOrder | undefined {
  const x = db
    .prepare(`SELECT * FROM cashin_orders WHERE customer = ? AND id <> ? AND status IN (${ACTIVE_SQL}) LIMIT 1`)
    .get(customer, except) as Row | undefined;
  return x && rowToOrder(x);
}

export type LimitCode = "per-sale" | "shop-day" | "customer-day" | "customer-month" | "customer-busy";

/** Why the customer cannot take `amount` now, or null. Call inside the same sync block as the write. */
export function customerRefusal(db: DB, customer: string, amount: bigint, limits: Limits, now: number): LimitCode | null {
  if (activeOrderOf(db, customer)) return "customer-busy";
  if (used(db, "customer", customer, DAY, now) + amount > limits.customerDay) return "customer-day";
  if (used(db, "customer", customer, MONTH, now) + amount > limits.customerMonth) return "customer-month";
  return null;
}

export function insertCashIn(
  db: DB,
  o: Pick<CashInOrder, "id" | "sarraf" | "shop" | "customer" | "amount" | "fiat" | "sellRate" | "commissionBps" | "fiatAmount">,
  now: number,
): void {
  db.prepare(
    `INSERT INTO cashin_orders (id, sarraf, shop, customer, amount, fiat, sell_rate, commission_bps, fiat_amount,
       status, created_at, expires_at, updated_at)
     VALUES (@id, @sarraf, @shop, @customer, @amount, @fiat, @sellRate, @commissionBps, @fiatAmount,
       'PENDING', @now, @expires, @now)`,
  ).run({ ...o, now, expires: now + ORDER_TTL_S });
}

const COLUMNS = {
  status: "status",
  customer: "customer",
  expiresAt: "expires_at",
  confirmedAt: "confirmed_at",
  cashAt: "cash_at",
  minBlock: "min_block",
  completedAt: "completed_at",
  settleTx: "settle_tx",
  settleLog: "settle_log",
  cancelledBy: "cancelled_by",
  disputedBy: "disputed_by",
  disputeReason: "dispute_reason",
  resolvedAt: "resolved_at",
} as const;

export function patchCashIn(
  db: DB,
  id: string,
  patch: Partial<Record<keyof typeof COLUMNS, string | number | null>>,
  now: number,
): void {
  const keys = Object.keys(patch) as (keyof typeof COLUMNS)[];
  const sets = [...keys.map((k) => `${COLUMNS[k]} = ?`), "updated_at = ?"];
  db.prepare(`UPDATE cashin_orders SET ${sets.join(", ")} WHERE id = ?`).run(...keys.map((k) => patch[k]), now, id);
}

/** Expire stale orders (releasing their reservation) and hand overdue ones to the sarraf. Returns the latter. */
export function sweep(db: DB, now: number): CashInOrder[] {
  db.prepare(
    `UPDATE cashin_orders SET status = 'EXPIRED', updated_at = ?
     WHERE status IN ('PENDING','CONFIRMED') AND expires_at <= ?`,
  ).run(now, now);
  const overdue = (
    db.prepare("SELECT * FROM cashin_orders WHERE status = 'CASH_RECEIVED' AND cash_at <= ?").all(now - SETTLE_TTL_S) as Row[]
  ).map(rowToOrder);
  for (const o of overdue) patchCashIn(db, o.id, { status: "DISPUTED", disputeReason: "overdue" }, now);
  return overdue;
}

interface TransferRow {
  tx_hash: string;
  log_index: number;
  block_number: number;
  args: string;
}

/** A TransferSingle of exactly the order, after the block the order was agreed at. */
function transferMatches(o: CashInOrder, t: TransferRow): boolean {
  const a = JSON.parse(t.args) as Record<string, string>;
  return (
    !!o.customer &&
    o.minBlock !== null &&
    t.block_number > o.minBlock &&
    a.from?.toLowerCase() === o.shop &&
    a.to?.toLowerCase() === o.customer &&
    a.value === o.amount
  );
}

const TRANSFERS = "SELECT tx_hash, log_index, block_number, args FROM events WHERE contract = 'iouToken' AND event = 'TransferSingle'";

/**
 * Settle orders from the indexed events. Run only after a complete sync pass
 * (mid-pass the reorg window is empty). A completion whose transfer is no
 * longer there (reorg) goes back to waiting; each transfer settles one order.
 */
export function reconcileCashIns(db: DB, now: number): { completed: CashInOrder[]; reverted: CashInOrder[] } {
  return db.transaction(() => {
    const completed: CashInOrder[] = [];
    const reverted: CashInOrder[] = [];
    // Only recent ones: the sync rewrites the last REORG_DEPTH blocks, never older history.
    const done = db
      .prepare("SELECT * FROM cashin_orders WHERE status = 'COMPLETED' AND completed_at > ?")
      .all(now - DAY) as Row[];
    const at = db.prepare(`${TRANSFERS} AND tx_hash = ? AND log_index = ?`);
    for (const x of done) {
      const o = rowToOrder(x);
      const t = at.get(o.settleTx, x.settle_log) as TransferRow | undefined;
      if (t && transferMatches(o, t)) continue;
      patchCashIn(db, o.id, { status: "CASH_RECEIVED", completedAt: null, settleTx: null, settleLog: null }, now);
      reverted.push(o);
    }
    // Orders that may still settle. Waiting-for-transfer before disputed ones.
    const open = (
      db
        .prepare(
          `SELECT * FROM cashin_orders WHERE status IN ('CASH_RECEIVED','DISPUTED') AND min_block IS NOT NULL
           ORDER BY status = 'CASH_RECEIVED' DESC, min_block ASC, created_at ASC`,
        )
        .all() as Row[]
    ).map(rowToOrder);
    const claimed = db.prepare("SELECT 1 FROM cashin_orders WHERE settle_tx = ? AND settle_log = ?");
    const after = db.prepare(`${TRANSFERS} AND block_number > ? ORDER BY block_number, log_index`);
    for (const o of open) {
      const t = (after.all(o.minBlock) as TransferRow[]).find(
        (t) => transferMatches(o, t) && !claimed.get(t.tx_hash, t.log_index),
      );
      if (!t) continue;
      patchCashIn(db, o.id, { status: "COMPLETED", completedAt: now, settleTx: t.tx_hash, settleLog: t.log_index }, now);
      completed.push(o);
    }
    return { completed, reverted };
  })();
}
