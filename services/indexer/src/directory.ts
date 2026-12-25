/**
 * The directory: who a @handle, phone number, email or short-lived pay token
 * points to. OFF chain on purpose (a public handle → wallet registry would
 * expose every member's balance and history), so THIS SQLite database is the
 * only copy: ops/prod/backup.sh carries it, and it must never be deleted to
 * force a resync.
 *
 *  - Phone numbers and emails are stored as HMAC-SHA256 under a server-side
 *    pepper held outside the DB (DIRECTORY_PEPPER). A keyed hash, not a salted
 *    one: the identifier space is small, so a stolen file must resolve nothing.
 *  - Handles are unique, one per account, and RETIRED forever on release or
 *    revocation: a printed sticker may stop working, but can never start
 *    paying someone else.
 *  - Lookups are rate-limited per account and per IP, and misses count.
 */
import { createHmac, randomBytes } from "node:crypto";
import { PAY_TOKEN_TTL_SECONDS } from "@dovizir/sdk";
import type { DB } from "./db.js";

/** Lookups per signed-in account and per client IP, per minute and per day. */
export const LOOKUP_LIMITS = {
  account: { minute: 30, day: 500 },
  ip: { minute: 60, day: 2_000 },
};

export function initDirectorySchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS directory (
      id_hash    TEXT PRIMARY KEY,   -- hmac-sha256(pepper, normalized id); never the id
      wallet     TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS directory_lookups (
      requester  TEXT NOT NULL,
      at         INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS directory_lookups_by_requester
      ON directory_lookups (requester, at);
    CREATE TABLE IF NOT EXISTS handles (
      handle     TEXT PRIMARY KEY,
      account    TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      retired_at INTEGER,            -- set = retired forever
      retired_by TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS handles_active ON handles (account) WHERE retired_at IS NULL;
    CREATE TABLE IF NOT EXISTS pay_tokens (
      token      TEXT PRIMARY KEY,
      account    TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
}

// ------------------------------------------------------------------ contacts

/**
 * One canonical spelling per identifier, or "+98 912..." and "0098912..."
 * would be two different contacts.
 *  - emails: trim + lowercase
 *  - phones: strip separators; "00" prefix becomes "+"
 */
export function normalizeIdentifier(raw: string): string {
  const s = raw.trim();
  if (s.includes("@")) return s.toLowerCase();
  let digits = s.replace(/[\s\-().]/g, "");
  if (digits.startsWith("00")) digits = "+" + digits.slice(2);
  return digits;
}

/** An email or an international phone number (never a @handle or a bare handle). */
export function looksLikeContact(raw: string): boolean {
  const s = raw.trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return true;
  return /^(\+|00)\d{7,15}$/.test(s.replace(/[\s\-().]/g, ""));
}

function idHash(pepper: string, identifier: string): string {
  return createHmac("sha256", pepper).update(normalizeIdentifier(identifier)).digest("hex");
}

/** Re-registering an identifier moves it: that is the device-change path. */
export function registerContact(db: DB, pepper: string, identifier: string, wallet: string): void {
  db.prepare(
    `INSERT INTO directory (id_hash, wallet, updated_at) VALUES (?, ?, 0)
     ON CONFLICT(id_hash) DO UPDATE SET wallet = excluded.wallet`,
  ).run(idHash(pepper, identifier), wallet.toLowerCase());
}

export function accountOfContact(db: DB, pepper: string, identifier: string): string | null {
  const row = db.prepare(`SELECT wallet FROM directory WHERE id_hash = ?`).get(idHash(pepper, identifier)) as
    | { wallet: string }
    | undefined;
  return row?.wallet ?? null;
}

// ------------------------------------------------------------------ handles

export function handleOfAccount(db: DB, account: string): string | null {
  const row = db
    .prepare(`SELECT handle FROM handles WHERE account = ? AND retired_at IS NULL`)
    .get(account.toLowerCase()) as { handle: string } | undefined;
  return row?.handle ?? null;
}

export function accountOfHandle(db: DB, handle: string): string | null {
  const row = db.prepare(`SELECT account FROM handles WHERE handle = ? AND retired_at IS NULL`).get(handle) as
    | { account: string }
    | undefined;
  return row?.account ?? null;
}

/** Every active handle, account → handle (ops dashboard). */
export function activeHandles(db: DB): Map<string, string> {
  const rows = db.prepare(`SELECT account, handle FROM handles WHERE retired_at IS NULL`).all() as {
    account: string;
    handle: string;
  }[];
  return new Map(rows.map((r) => [r.account, r.handle]));
}

/** The caller has checked validity, membership and the signature. */
export function claimHandle(db: DB, account: string, handle: string, now: number): "ok" | "has-handle" | "unavailable" {
  if (handleOfAccount(db, account)) return "has-handle";
  const r = db
    .prepare(`INSERT OR IGNORE INTO handles (handle, account, claimed_at) VALUES (?, ?, ?)`)
    .run(handle, account.toLowerCase(), now);
  return r.changes === 1 ? "ok" : "unavailable";
}

export function retireHandle(db: DB, account: string, handle: string, by: string, now: number): boolean {
  return (
    db
      .prepare(`UPDATE handles SET retired_at = ?, retired_by = ? WHERE handle = ? AND account = ? AND retired_at IS NULL`)
      .run(now, by.toLowerCase(), handle, account.toLowerCase()).changes === 1
  );
}

// ------------------------------------------------------- pay tokens and codes

export function createPayToken(db: DB, account: string, now: number): { token: string; expiresAt: number } {
  const who = account.toLowerCase();
  const token = `~${randomBytes(16).toString("base64url")}`;
  const expiresAt = now + PAY_TOKEN_TTL_SECONDS;
  db.prepare(`DELETE FROM pay_tokens WHERE expires_at <= ?`).run(now);
  // A few live tokens per account at most: the oldest go first.
  db.prepare(
    `DELETE FROM pay_tokens WHERE account = ? AND token NOT IN
       (SELECT token FROM pay_tokens WHERE account = ? ORDER BY expires_at DESC LIMIT 4)`,
  ).run(who, who);
  db.prepare(`INSERT INTO pay_tokens (token, account, expires_at) VALUES (?, ?, ?)`).run(token, who, expiresAt);
  return { token, expiresAt };
}

export function accountOfToken(db: DB, token: string, now: number): string | null {
  const row = db.prepare(`SELECT account FROM pay_tokens WHERE token = ? AND expires_at > ?`).get(token, now) as
    | { account: string }
    | undefined;
  return row?.account ?? null;
}

/**
 * The six digits payer and payee compare. Keyed with the pepper, so seeing one
 * (a screen, a sticker) does not let anyone find the address behind it by
 * hashing every address on chain.
 */
export function checkCode(pepper: string, account: string): string {
  const mac = createHmac("sha256", pepper).update(`check-code:${account.toLowerCase()}`).digest();
  return (mac.readUInt32BE(0) % 1_000_000).toString().padStart(6, "0");
}

// ------------------------------------------------------------------ rate limit

/** Spend one lookup for (account, ip); false once any window is used up. */
export function spendLookup(db: DB, account: string, ip: string, now: number): boolean {
  const count = db.prepare(`SELECT COUNT(*) AS n FROM directory_lookups WHERE requester = ? AND at > ?`);
  const add = db.prepare(`INSERT INTO directory_lookups (requester, at) VALUES (?, ?)`);
  const keys = [
    [`a:${account.toLowerCase()}`, LOOKUP_LIMITS.account],
    [`i:${ip}`, LOOKUP_LIMITS.ip],
  ] as const;
  return db.transaction(() => {
    db.prepare(`DELETE FROM directory_lookups WHERE at <= ?`).run(now - 86_400);
    for (const [key, limit] of keys) {
      const minute = (count.get(key, now - 60) as { n: number }).n;
      const day = (count.get(key, now - 86_400) as { n: number }).n;
      if (minute >= limit.minute || day >= limit.day) return false;
    }
    for (const [key] of keys) add.run(key, now);
    return true;
  })();
}
