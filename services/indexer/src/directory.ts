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
 *  - Lookups are rate-limited per account and per IP, and misses count. So are
 *    a sarraf's registrations, refusals included.
 *  - Anybody can become a sarraf and add members. Until a sarraf has been
 *    certified once, it and its members ("newcomers") get small limits of their
 *    own on lookups and new handles.
 */
import { createHmac, randomBytes } from "node:crypto";
import { PAY_TOKEN_TTL_SECONDS } from "@dovizir/sdk";
import type { DB } from "./db.js";

/** Lookups per signed-in account and per client IP, per minute and per day. */
export const LOOKUP_LIMITS = {
  account: { minute: 30, day: 500 },
  ip: { minute: 60, day: 2_000 },
};
/** On top, for newcomers, when what they look up could be guessed (a handle, a phone number, an email). */
export const NEWCOMER_LOOKUPS = {
  member: { minute: 10, day: 40 },
  /** The sarraf and all its members together. */
  sarraf: { minute: 30, day: 300 },
  /** Phone numbers and emails, all newcomers together. */
  contacts: { day: 1_000 },
};
/**
 * Phone numbers and emails one certified sarraf registers. The answer tells
 * whether somebody has the number already, so refusals count too.
 */
export const REGISTRATIONS = { minute: 10, day: 50 };
/** New handles. A handle is gone for good once used, so nobody may use up many. */
export const HANDLE_CLAIMS = {
  accountYear: 3,
  newcomers: {
    /** The members of one sarraf together. */
    sarraf: { day: 20 },
    /** All newcomers together: becoming a sarraf costs next to nothing. */
    all: { day: 200 },
  },
};

export function initDirectorySchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS directory (
      id_hash    TEXT PRIMARY KEY,   -- hmac-sha256(pepper, normalized id); never the id
      wallet     TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS directory_lookups (
      requester  TEXT NOT NULL,      -- whose limit (also counts newcomers' handles, and registrations); kept a day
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

/**
 * The caller has checked validity, membership and the signature. `newSarraf`:
 * the account's sarraf, if it has never been certified.
 */
export function claimHandle(
  db: DB,
  account: string,
  handle: string,
  now: number,
  newSarraf: string | null = null,
): "ok" | "has-handle" | "unavailable" | "too-many" | "too-many-today" {
  const who = account.toLowerCase();
  return db.transaction(() => {
    if (handleOfAccount(db, who)) return "has-handle";
    const year = db.prepare(`SELECT COUNT(*) AS n FROM handles WHERE account = ? AND claimed_at > ?`).get(who, now - 365 * 86_400) as { n: number };
    if (year.n >= HANDLE_CLAIMS.accountYear) return "too-many";
    const uses: Use[] = newSarraf
      ? [[`c:${newSarraf.toLowerCase()}`, HANDLE_CLAIMS.newcomers.sarraf], ["c:all", HANDLE_CLAIMS.newcomers.all]]
      : [];
    if (!hasRoom(db, uses, now)) return "too-many-today";
    const r = db.prepare(`INSERT OR IGNORE INTO handles (handle, account, claimed_at) VALUES (?, ?, ?)`).run(handle, who, now);
    if (r.changes !== 1) return "unavailable";
    count(db, uses, now);
    return "ok";
  })();
}

export function retireHandle(db: DB, account: string, handle: string, by: string, now: number): boolean {
  return (
    db
      .prepare(`UPDATE handles SET retired_at = ?, retired_by = ? WHERE handle = ? AND account = ? AND retired_at IS NULL`)
      .run(now, by.toLowerCase(), handle, account.toLowerCase()).changes === 1
  );
}

// ------------------------------------------------------------------ pay tokens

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

// ------------------------------------------------------------------ rate limit

type Use = [whose: string, limit: { minute?: number; day: number }];

function hasRoom(db: DB, uses: Use[], now: number): boolean {
  const n = db.prepare(`SELECT COUNT(*) AS n FROM directory_lookups WHERE requester = ? AND at > ?`);
  const since = (whose: string, seconds: number) => (n.get(whose, now - seconds) as { n: number }).n;
  return uses.every(([whose, { minute, day }]) => (minute === undefined || since(whose, 60) < minute) && since(whose, 86_400) < day);
}

function count(db: DB, uses: Use[], now: number): void {
  db.prepare(`DELETE FROM directory_lookups WHERE at <= ?`).run(now - 86_400);
  const add = db.prepare(`INSERT INTO directory_lookups (requester, at) VALUES (?, ?)`);
  for (const [whose] of uses) add.run(whose, now);
}

function spend(db: DB, uses: Use[], now: number): boolean {
  return db.transaction(() => {
    if (!hasRoom(db, uses, now)) return false;
    count(db, uses, now);
    return true;
  })();
}

/** Spend one registration of a contact by `sarraf`; false once a window is used up. */
export function spendRegistration(db: DB, sarraf: string, now: number): boolean {
  return spend(db, [[`r:${sarraf.toLowerCase()}`, REGISTRATIONS]], now);
}

/**
 * Spend one lookup for (account, ip); false once any window is used up.
 * `newcomer`: for a guessable lookup by a newcomer, its sarraf and whether it
 * asks for a phone number or email.
 */
export function spendLookup(
  db: DB,
  account: string,
  ip: string,
  now: number,
  newcomer: { sarraf: string; contact: boolean } | null = null,
): boolean {
  const who = account.toLowerCase();
  const uses: Use[] = [[`a:${who}`, LOOKUP_LIMITS.account], [`i:${ip}`, LOOKUP_LIMITS.ip]];
  if (newcomer) {
    const sarraf = newcomer.sarraf.toLowerCase();
    // The desk itself looks up customers all day: only the shared limit.
    if (who !== sarraf) uses.push([`n:${who}`, NEWCOMER_LOOKUPS.member]);
    uses.push([`s:${sarraf}`, NEWCOMER_LOOKUPS.sarraf]);
    if (newcomer.contact) uses.push(["s:contacts", NEWCOMER_LOOKUPS.contacts]);
  }
  return spend(db, uses, now);
}
