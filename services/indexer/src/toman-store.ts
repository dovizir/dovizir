/**
 * Toman through representatives, stage 2 (server): checked names,
 * representatives and their accounts, the co-signed ledger, the computed
 * figures, deal records with the one shared card, and the one deal check.
 *
 * Everything here is synchronous, so a check-then-write never has an await in
 * the middle (same rule as the ramp and shop stores). Signatures are verified by the routes
 * before they call in.
 *
 * Never stored in plain text: checked names (with the sarraf's signature over
 * them), card numbers, cardholder names, شبا. Never stored at all: the
 * customer's saved cards (they stay on the phone). Never stored as a number:
 * the figures held / on its way / ready to pay (always folded from the ledger).
 */
import { randomUUID } from "node:crypto";
import {
  tomanEntryHash,
  type NameCheckMethod,
  type TomanEntryKind,
  type TomanPayWay,
  type TomanReceiveWay,
  type TomanRepKind,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import {
  addWorkingDays,
  bankFeeOf,
  bankMonthOf,
  commissionOf,
  localDayOf,
  nextWorkingDayStart,
  type TomanSettings,
} from "./toman-settings.js";
import {
  receiveRoom,
  sendRoom,
  type AccountKind,
  type BankAccount,
  type LimitOverrides,
  type Method,
} from "./toman-split.js";

export const GENESIS = `0x${"0".repeat(64)}` as const;
export const DAY = 86_400;
export const WEEK = 7 * DAY;

export function initTomanSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_names (
      member     TEXT PRIMARY KEY,
      sarraf     TEXT NOT NULL,
      method     TEXT NOT NULL,
      issued_at  INTEGER NOT NULL,
      blob       TEXT NOT NULL,   -- AES-GCM {name, signature}; AAD "name|<member>|<sarraf>"
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS toman_reps (
      rep             TEXT PRIMARY KEY,
      sarraf          TEXT NOT NULL,
      kind            TEXT NOT NULL,
      ceiling         TEXT NOT NULL,
      working_amount  TEXT NOT NULL,
      pays            TEXT NOT NULL,
      receives        TEXT NOT NULL,
      commission_bps  INTEGER NOT NULL,
      paused          INTEGER NOT NULL,
      issued_at       INTEGER NOT NULL,
      appointed_at    INTEGER NOT NULL,
      open            INTEGER NOT NULL DEFAULT 0,
      own_offer       TEXT NOT NULL DEFAULT '0',
      pos_accepted_at INTEGER,
      limits          TEXT NOT NULL DEFAULT '{}',
      used_up_day     INTEGER,
      settle_at       INTEGER,
      settle_amount   TEXT,
      settle_due      INTEGER,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS toman_reps_by_sarraf ON toman_reps (sarraf);
    CREATE TABLE IF NOT EXISTS toman_rep_accounts (
      id         TEXT PRIMARY KEY,
      rep        TEXT NOT NULL,
      bank       TEXT NOT NULL,
      kind       TEXT NOT NULL,
      receives   INTEGER NOT NULL,
      pays       INTEGER NOT NULL,
      has_card   INTEGER NOT NULL,
      nickname   TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      removed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS toman_accounts_by_rep ON toman_rep_accounts (rep);
    -- Append-only: rows are never updated or deleted. Each row's hash is the
    -- EIP-712 hash of its content (prevHash included), so the chain shows any edit.
    CREATE TABLE IF NOT EXISTS toman_ledger (
      rep        TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      hash       TEXT NOT NULL UNIQUE,
      prev_hash  TEXT NOT NULL,
      sarraf     TEXT NOT NULL,
      kind       TEXT NOT NULL,
      amount     TEXT NOT NULL,
      account    TEXT NOT NULL,
      to_account TEXT NOT NULL,
      method     TEXT NOT NULL,
      ref        TEXT NOT NULL,
      usdt       TEXT NOT NULL,
      rate       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      proposer   TEXT NOT NULL,
      PRIMARY KEY (rep, seq)
    );
    CREATE TABLE IF NOT EXISTS toman_ledger_sigs (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      rep       TEXT NOT NULL,
      signer    TEXT NOT NULL,
      hashes    TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      signature TEXT NOT NULL,
      at        INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS toman_ledger_signed (
      hash   TEXT NOT NULL,
      signer TEXT NOT NULL,
      sig_id INTEGER NOT NULL,
      PRIMARY KEY (hash, signer)
    );
    -- Toman booked although its receiver never confirmed it: three days passed
    -- without an answer and the escrow paid. Its entries say so ({Entry.unconfirmed}).
    CREATE TABLE IF NOT EXISTS toman_unconfirmed (
      ref TEXT PRIMARY KEY,   -- the entries' ref
      rep TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS toman_reservations (
      id          TEXT PRIMARY KEY,
      rep         TEXT NOT NULL,
      amount      TEXT NOT NULL,
      account     TEXT NOT NULL,
      method      TEXT NOT NULL,
      auto        INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      released_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS toman_res_by_rep ON toman_reservations (rep, released_at);
    CREATE TABLE IF NOT EXISTS toman_deals (
      id         TEXT PRIMARY KEY,
      customer   TEXT NOT NULL,
      sarraf     TEXT NOT NULL,
      rep        TEXT,
      direction  TEXT NOT NULL,
      usdt       TEXT NOT NULL,
      status     TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      ended_at   INTEGER,
      card_blob  TEXT             -- AES-GCM {card, holder, sheba}; AAD "card|<id>"
    );
    CREATE INDEX IF NOT EXISTS toman_deals_by_customer ON toman_deals (customer, created_at);
    -- Hawala a representative sent its sarraf to buy toman (settling), as read from
    -- the chain: the transaction is the proof, each one counted once.
    CREATE TABLE IF NOT EXISTS toman_hawala_payments (
      tx_hash    TEXT PRIMARY KEY,
      rep        TEXT NOT NULL,
      sarraf     TEXT NOT NULL,
      usdt       TEXT NOT NULL,
      toman      TEXT NOT NULL,
      rate       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // A representative's own card / شبا (flow 4: customers pay into it), encrypted; added after the first accounts.
  const cols = db.prepare("PRAGMA table_info(toman_rep_accounts)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "number_blob")) db.exec("ALTER TABLE toman_rep_accounts ADD COLUMN number_blob TEXT");
  if (!cols.some((c) => c.name === "has_sheba")) db.exec("ALTER TABLE toman_rep_accounts ADD COLUMN has_sheba INTEGER NOT NULL DEFAULT 0");
  if (!cols.some((c) => c.name === "has_number")) db.exec("ALTER TABLE toman_rep_accounts ADD COLUMN has_number INTEGER NOT NULL DEFAULT 0");
}

type Row = Record<string, unknown>;
const lc = (a: string) => a.toLowerCase();

// =============================================================== checked names

export const NAME_RE_BAD = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export interface NameCheckInput {
  member: string;
  sarraf: string;
  name: string;
  method: NameCheckMethod;
  issuedAt: number;
  signature: string;
}

const nameAad = (member: string, sarraf: string) => `name|${lc(member)}|${lc(sarraf)}`;

/**
 * Store a verified check. "stale" if a check by the same sarraf with an equal
 * or later issuedAt is stored. A check by a different sarraf (the member
 * moved) always replaces the old one, which is void anyway.
 */
export function storeNameCheck(db: DB, key: DataKey | null, c: NameCheckInput, now: number): "ok" | "stale" {
  const blob = seal(key, JSON.stringify({ name: c.name, signature: c.signature }), nameAad(c.member, c.sarraf));
  const r = db
    .prepare(
      `INSERT INTO toman_names (member, sarraf, method, issued_at, blob, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(member) DO UPDATE SET sarraf = excluded.sarraf, method = excluded.method,
         issued_at = excluded.issued_at, blob = excluded.blob, created_at = excluded.created_at
       WHERE toman_names.sarraf <> excluded.sarraf OR excluded.issued_at > toman_names.issued_at`,
    )
    .run(lc(c.member), lc(c.sarraf), c.method, c.issuedAt, blob, now);
  return r.changes === 1 ? "ok" : "stale";
}

export interface NameStatus {
  checked: boolean;
  /** A check exists but the member has since moved to another sarraf. */
  void: boolean;
  /** Who checked (the sarraf's address: callers map it to a name for members). */
  sarraf: string | null;
  method: NameCheckMethod | null;
  checkedAt: number | null;
}

/** Status without decrypting. `homeSarraf` = the member's sarraf now (indexed MemberRegistry events). */
export function nameStatus(db: DB, member: string, homeSarraf: string | undefined): NameStatus {
  const x = db.prepare("SELECT sarraf, method, issued_at FROM toman_names WHERE member = ?").get(lc(member)) as Row | undefined;
  if (!x) return { checked: false, void: false, sarraf: null, method: null, checkedAt: null };
  const valid = !!homeSarraf && lc(homeSarraf) === x.sarraf;
  return {
    checked: valid,
    void: !valid,
    sarraf: x.sarraf as string,
    method: x.method as NameCheckMethod,
    checkedAt: x.issued_at as number,
  };
}

export interface CheckedName {
  name: string;
  sarraf: string;
  method: NameCheckMethod;
  checkedAt: number;
}

/** The checked name, decrypted, or null (none / void / does not open). Callers decide who may see it. */
export function checkedName(db: DB, key: DataKey | null, member: string, homeSarraf: string | undefined): CheckedName | null {
  const x = db.prepare("SELECT * FROM toman_names WHERE member = ?").get(lc(member)) as Row | undefined;
  if (!x || !homeSarraf || lc(homeSarraf) !== x.sarraf) return null;
  const plain = open(key, x.blob as string, nameAad(member, x.sarraf as string));
  if (plain === null) return null;
  const { name } = JSON.parse(plain) as { name: string };
  return { name, sarraf: x.sarraf as string, method: x.method as NameCheckMethod, checkedAt: x.issued_at as number };
}

// =============================================================== representatives

export type PayWay = TomanPayWay;
export type ReceiveWay = TomanReceiveWay;

export interface Rep {
  rep: string;
  sarraf: string;
  kind: TomanRepKind;
  ceiling: bigint;
  workingAmount: bigint;
  pays: PayWay[];
  receives: ReceiveWay[];
  commissionBps: number;
  paused: boolean;
  issuedAt: number;
  appointedAt: number;
  open: boolean;
  /** Own toman the shop offers (0 = off, the starting value). */
  ownOffer: bigint;
  /** When the representative accepted the two کارتخوان risks (null = not). */
  posAcceptedAt: number | null;
  limits: LimitOverrides;
  /** Local day the representative said "my limit is used up today". */
  usedUpDay: number | null;
  settle: { at: number; amount: bigint; due: number } | null;
  updatedAt: number;
}

function parseOverrides(json: string): LimitOverrides {
  const raw = JSON.parse(json) as {
    methods?: Record<string, { perTransfer?: string; perDay?: string }>;
    person?: Record<string, { daily?: string; monthly?: string }>;
  };
  const out: LimitOverrides = {};
  if (raw.methods) {
    out.methods = {};
    for (const [m, v] of Object.entries(raw.methods))
      out.methods[m as Method] = {
        ...(v.perTransfer !== undefined ? { perTransfer: BigInt(v.perTransfer) } : {}),
        ...(v.perDay !== undefined ? { perDay: BigInt(v.perDay) } : {}),
      };
  }
  if (raw.person) {
    out.person = {};
    for (const [k, v] of Object.entries(raw.person))
      out.person[k as AccountKind] = {
        ...(v.daily !== undefined ? { daily: BigInt(v.daily) } : {}),
        ...(v.monthly !== undefined ? { monthly: BigInt(v.monthly) } : {}),
      };
  }
  return out;
}

const rowToRep = (x: Row): Rep => ({
  rep: x.rep as string,
  sarraf: x.sarraf as string,
  kind: x.kind as TomanRepKind,
  ceiling: BigInt(x.ceiling as string),
  workingAmount: BigInt(x.working_amount as string),
  pays: JSON.parse(x.pays as string),
  receives: JSON.parse(x.receives as string),
  commissionBps: x.commission_bps as number,
  paused: x.paused === 1,
  issuedAt: x.issued_at as number,
  appointedAt: x.appointed_at as number,
  open: x.open === 1,
  ownOffer: BigInt(x.own_offer as string),
  posAcceptedAt: (x.pos_accepted_at as number | null) ?? null,
  limits: parseOverrides(x.limits as string),
  usedUpDay: (x.used_up_day as number | null) ?? null,
  settle:
    x.settle_at === null || x.settle_at === undefined
      ? null
      : { at: x.settle_at as number, amount: BigInt(x.settle_amount as string), due: x.settle_due as number },
  updatedAt: x.updated_at as number,
});

export function getRep(db: DB, rep: string): Rep | undefined {
  const x = db.prepare("SELECT * FROM toman_reps WHERE rep = ?").get(lc(rep)) as Row | undefined;
  return x && rowToRep(x);
}

export function repsOf(db: DB, sarraf: string): Rep[] {
  return (db.prepare("SELECT * FROM toman_reps WHERE sarraf = ? ORDER BY appointed_at").all(lc(sarraf)) as Row[]).map(rowToRep);
}

export interface RepTerms {
  kind: TomanRepKind;
  ceiling: bigint;
  workingAmount: bigint;
  pays: PayWay[];
  receives: ReceiveWay[];
  commissionBps: number;
  paused: boolean;
}

/**
 * The sarraf appoints (or changes the terms of) a representative. "taken" if
 * another sarraf has them; "stale" if equal-or-newer terms are stored. The
 * ceiling has no default: the route refuses a missing one before this.
 */
export function upsertRep(db: DB, sarraf: string, rep: string, t: RepTerms, issuedAt: number, now: number): "ok" | "taken" | "stale" {
  const prev = getRep(db, rep);
  if (prev && prev.sarraf !== lc(sarraf)) return "taken";
  if (prev && issuedAt <= prev.issuedAt) return "stale";
  const pays = JSON.stringify([...new Set(t.pays)].sort());
  const receives = JSON.stringify([...new Set(t.receives)].sort());
  if (!prev)
    db.prepare(
      `INSERT INTO toman_reps (rep, sarraf, kind, ceiling, working_amount, pays, receives, commission_bps, paused,
         issued_at, appointed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(lc(rep), lc(sarraf), t.kind, t.ceiling.toString(), t.workingAmount.toString(), pays, receives, t.commissionBps, t.paused ? 1 : 0, issuedAt, now, now);
  else
    db.prepare(
      `UPDATE toman_reps SET kind = ?, ceiling = ?, working_amount = ?, pays = ?, receives = ?, commission_bps = ?,
         paused = ?, issued_at = ?, updated_at = ? WHERE rep = ?`,
    ).run(t.kind, t.ceiling.toString(), t.workingAmount.toString(), pays, receives, t.commissionBps, t.paused ? 1 : 0, issuedAt, now, lc(rep));
  return "ok";
}

export interface RepSelf {
  open?: boolean;
  ownOffer?: bigint;
  limits?: LimitOverrides;
  usedUpToday?: boolean;
}

/** What the representative sets for themselves. Lowered limits can only lower (the splitter takes the minimum). */
export function patchRepSelf(db: DB, rep: string, p: RepSelf, settings: TomanSettings, now: number): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (p.open !== undefined) sets.push("open = ?"), vals.push(p.open ? 1 : 0);
  if (p.ownOffer !== undefined) sets.push("own_offer = ?"), vals.push(p.ownOffer.toString());
  if (p.limits !== undefined) sets.push("limits = ?"), vals.push(JSON.stringify(p.limits, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  if (p.usedUpToday !== undefined) sets.push("used_up_day = ?"), vals.push(p.usedUpToday ? localDayOf(now, settings).day : null);
  if (!sets.length) return;
  db.prepare(`UPDATE toman_reps SET ${sets.join(", ")}, updated_at = ? WHERE rep = ?`).run(...vals, now, lc(rep));
}

export function acceptPosRisks(db: DB, rep: string, now: number): void {
  db.prepare("UPDATE toman_reps SET pos_accepted_at = ?, updated_at = ? WHERE rep = ?").run(now, now, lc(rep));
}

/** کارتخوان is usable only when the sarraf allowed it AND the representative accepted both risks. */
export const posUsable = (r: Rep) => r.receives.includes("pos") && r.posAcceptedAt !== null;

// =============================================================== accounts

export interface RepAccount {
  id: string;
  rep: string;
  bank: string;
  kind: AccountKind;
  receives: boolean;
  pays: boolean;
  hasCard: boolean;
  /** A شبا is stored for it (customers can pay into it by پل, پایا, ساتنا). */
  hasSheba: boolean;
  /** Its card or شبا is stored (encrypted), so a customer of a large purchase can pay into it. */
  hasNumber: boolean;
  nickname: string;
  createdAt: number;
  removedAt: number | null;
}

const rowToAccount = (x: Row): RepAccount => ({
  id: x.id as string,
  rep: x.rep as string,
  bank: x.bank as string,
  kind: x.kind as AccountKind,
  receives: x.receives === 1,
  pays: x.pays === 1,
  hasCard: x.has_card === 1,
  hasSheba: x.has_sheba === 1,
  hasNumber: x.has_number === 1,
  nickname: x.nickname as string,
  createdAt: x.created_at as number,
  removedAt: (x.removed_at as number | null) ?? null,
});

/** A representative's own account number (card and/or شبا, with the holder's name), kept encrypted. */
export interface AccountNumber {
  card?: string;
  sheba?: string;
  holder: string;
}

const accountAad = (id: string) => `racct|${id}`;

export function addAccount(
  db: DB,
  rep: string,
  a: Pick<RepAccount, "bank" | "kind" | "receives" | "pays" | "hasCard" | "nickname">,
  now: number,
  /** Flow 4: the number customers pay into (sealed with the data key; refused without one). */
  number?: { key: DataKey | null; value: AccountNumber },
): RepAccount {
  const id = randomUUID();
  const blob = number ? seal(number.key, JSON.stringify(number.value), accountAad(id)) : null;
  const hasSheba = !!number?.value.sheba;
  // A stored number decides whether it has a card; without one, what the representative said.
  const hasCard = number ? !!number.value.card : a.hasCard;
  db.prepare(
    `INSERT INTO toman_rep_accounts (id, rep, bank, kind, receives, pays, has_card, nickname, created_at, number_blob, has_sheba, has_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, lc(rep), a.bank, a.kind, a.receives ? 1 : 0, a.pays ? 1 : 0, hasCard ? 1 : 0, a.nickname, now, blob, hasSheba ? 1 : 0, blob ? 1 : 0);
  return { id, rep: lc(rep), ...a, hasCard, hasSheba, hasNumber: !!blob, createdAt: now, removedAt: null };
}

/** The account's number, decrypted, or null. Callers release it only to the customer paying into that account. */
export function accountNumber(db: DB, key: DataKey | null, id: string): AccountNumber | null {
  const x = db.prepare("SELECT number_blob FROM toman_rep_accounts WHERE id = ?").get(id) as { number_blob: string | null } | undefined;
  if (!x?.number_blob) return null;
  const plain = open(key, x.number_blob, accountAad(id));
  return plain === null ? null : (JSON.parse(plain) as AccountNumber);
}

/** Removed accounts keep their history (the ledger names them) but carry nothing new. */
export function removeAccount(db: DB, rep: string, id: string, now: number): boolean {
  return db.prepare("UPDATE toman_rep_accounts SET removed_at = ? WHERE id = ? AND rep = ? AND removed_at IS NULL").run(now, id, lc(rep)).changes === 1;
}

export function accountsOf(db: DB, rep: string, withRemoved = false): RepAccount[] {
  return (
    db
      .prepare(`SELECT * FROM toman_rep_accounts WHERE rep = ? ${withRemoved ? "" : "AND removed_at IS NULL"} ORDER BY created_at, id`)
      .all(lc(rep)) as Row[]
  ).map(rowToAccount);
}

// =============================================================== ledger

export const ENTRY_KINDS: readonly TomanEntryKind[] = [
  "receive",
  "pay",
  "commission",
  "bank-fee",
  "move",
  "handover-sent",
  "handover-confirmed",
  "buy-with-hawala",
];

export interface Entry {
  rep: string;
  seq: number;
  hash: string;
  prevHash: string;
  sarraf: string;
  kind: TomanEntryKind;
  amount: bigint;
  account: string;
  toAccount: string;
  method: string;
  ref: string;
  usdt: bigint;
  rate: bigint;
  createdAt: number;
  proposer: string;
  /** Who has co-signed it (from toman_ledger_signed). */
  signedBy: string[];
  /**
   * Buying toman with hawala whose transfer the server read on chain (toman_hawala_payments):
   * the hawala arriving is the sarraf's side of it, so the representative's signature is enough.
   */
  onChain?: boolean;
  /**
   * A fact the representative already stated by acting, so it counts with no
   * signature: a purchase the representative confirmed on chain, or let pass its
   * three days (its receipt, commission and fee), or toman another
   * representative sent that this one confirmed arrived. Withholding a signature
   * or an answer cannot keep such debt off the books.
   */
  fact?: boolean;
  /** Nobody confirmed this toman: three days without an answer counted as receipt. */
  unconfirmed?: boolean;
}

const rowToEntry = (x: Row, signedBy: string[]): Entry => ({
  rep: x.rep as string,
  seq: x.seq as number,
  hash: x.hash as string,
  prevHash: x.prev_hash as string,
  sarraf: x.sarraf as string,
  kind: x.kind as TomanEntryKind,
  amount: BigInt(x.amount as string),
  account: x.account as string,
  toAccount: x.to_account as string,
  method: x.method as string,
  ref: x.ref as string,
  usdt: BigInt(x.usdt as string),
  rate: BigInt(x.rate as string),
  createdAt: x.created_at as number,
  proposer: x.proposer as string,
  signedBy,
});

export interface Deployment {
  chainId: number;
  guard: string;
}

export function hashOf(e: Omit<Entry, "hash" | "signedBy" | "proposer">, d: Deployment): string {
  return tomanEntryHash(
    {
      representative: e.rep as `0x${string}`,
      sarraf: e.sarraf as `0x${string}`,
      seq: BigInt(e.seq),
      kind: e.kind,
      amount: e.amount,
      account: e.account,
      toAccount: e.toAccount,
      method: e.method,
      ref: e.ref,
      usdt: e.usdt,
      rate: e.rate,
      prevHash: e.prevHash as `0x${string}`,
      createdAt: BigInt(e.createdAt),
    },
    d.chainId,
    d.guard as `0x${string}`,
  );
}

export interface NewEntry {
  kind: TomanEntryKind;
  amount: bigint;
  account?: string;
  toAccount?: string;
  method?: string;
  ref?: string;
  usdt?: bigint;
  rate?: bigint;
}

export class EntryRefused extends Error {}

/**
 * Most entries a side may have proposed that still wait for a signature. Every
 * read folds (and re-hashes) the whole ledger, so without a cap one party could
 * pile up unsigned entries until the indexer's event loop stalls on them.
 */
export const MAX_PENDING_PROPOSALS = 100;

/** Entries of `rep` proposed by `proposer` that do not count yet (one side's signature missing). */
export function pendingProposals(db: DB, rep: string, proposer: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM toman_ledger l
         WHERE l.rep = ? AND l.proposer = ?
           AND (NOT EXISTS (SELECT 1 FROM toman_ledger_signed s WHERE s.hash = l.hash AND s.signer = l.rep)
             OR NOT EXISTS (SELECT 1 FROM toman_ledger_signed s WHERE s.hash = l.hash AND s.signer = l.sarraf))`,
      )
      .get(lc(rep), lc(proposer)) as { n: number }
  ).n;
}

/**
 * Append entries for `rep` in one transaction (each chained to the one before). Returns them, unsigned.
 * `maxPending`: refuse if the proposer would then have more than this many entries waiting for a signature
 * (the routes pass MAX_PENDING_PROPOSALS for what a party proposes by hand).
 */
export function appendEntries(db: DB, d: Deployment, rep: string, proposer: string, items: NewEntry[], now: number, opts: { maxPending?: number } = {}): Entry[] {
  const r = getRep(db, rep);
  if (!r) throw new EntryRefused("not a representative");
  const accounts = new Map(accountsOf(db, rep, true).map((a) => [a.id, a]));
  return db.transaction(() => {
    if (opts.maxPending !== undefined && pendingProposals(db, r.rep, proposer) + items.length > opts.maxPending)
      throw new EntryRefused(`at most ${opts.maxPending} entries may wait for a signature: have the other side sign first`);
    const last = db.prepare("SELECT seq, hash FROM toman_ledger WHERE rep = ? ORDER BY seq DESC LIMIT 1").get(r.rep) as
      | { seq: number; hash: string }
      | undefined;
    let seq = last ? last.seq : 0;
    let prev = last ? last.hash : GENESIS;
    const out: Entry[] = [];
    const ins = db.prepare(
      `INSERT INTO toman_ledger (rep, seq, hash, prev_hash, sarraf, kind, amount, account, to_account, method, ref, usdt, rate, created_at, proposer)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const it of items) {
      if (!ENTRY_KINDS.includes(it.kind)) throw new EntryRefused("unknown entry kind");
      if (it.amount <= 0n) throw new EntryRefused("amount must be positive");
      const account = it.account ?? "";
      const toAccount = it.toAccount ?? "";
      if (account && !accounts.has(account)) throw new EntryRefused("not one of the representative's accounts");
      if (toAccount && !accounts.has(toAccount)) throw new EntryRefused("not one of the representative's accounts");
      if ((it.kind === "pay" || it.kind === "move" || it.kind === "handover-sent") && !account)
        throw new EntryRefused("name the account the toman left from");
      if (it.kind === "pay" && account && !accounts.get(account)!.pays) throw new EntryRefused("that account is not marked as paying");
      if (it.kind === "move" && (!toAccount || toAccount === account)) throw new EntryRefused("a move needs a different receiving account");
      if (it.kind === "buy-with-hawala" && (!it.usdt || !it.rate)) throw new EntryRefused("buying toman with hawala needs the USDT and the mid rate");
      const e = {
        rep: r.rep,
        seq: ++seq,
        prevHash: prev,
        sarraf: r.sarraf,
        kind: it.kind,
        amount: it.amount,
        account,
        toAccount,
        method: it.method ?? "",
        ref: it.ref ?? "",
        usdt: it.usdt ?? 0n,
        rate: it.rate ?? 0n,
        createdAt: now,
      };
      const hash = hashOf(e, d);
      ins.run(e.rep, e.seq, hash, e.prevHash, e.sarraf, e.kind, e.amount.toString(), e.account, e.toAccount, e.method, e.ref, e.usdt.toString(), e.rate.toString(), e.createdAt, lc(proposer));
      out.push({ ...e, hash, proposer: lc(proposer), signedBy: [] });
      prev = hash;
    }
    return out;
  })();
}

/**
 * A toman payment received or paid out for the sarraf, with its commission and
 * the bank fee the sarraf repays, as one batch (one signature from each side
 * covers all three). Settling (handover, buying with hawala) earns nothing.
 */
export function appendPayment(
  db: DB,
  d: Deployment,
  settings: TomanSettings,
  rep: string,
  proposer: string,
  p: { kind: "receive" | "pay"; amount: bigint; account: string; method: Method | "pos" | "transfer" | "cash"; ref: string },
  now: number,
): Entry[] {
  const r = getRep(db, rep);
  if (!r) throw new EntryRefused("not a representative");
  const items: NewEntry[] = [{ kind: p.kind, amount: p.amount, account: p.account, method: p.method, ref: p.ref }];
  const commission = commissionOf(p.amount, r.commissionBps);
  if (commission > 0n) items.push({ kind: "commission", amount: commission, method: p.method, ref: p.ref });
  const feeMethod = p.kind === "pay" ? (p.method as Method) : p.method === "pos" ? "pos" : null;
  if (feeMethod && settings.fees[feeMethod]) {
    const fee = bankFeeOf(p.amount, feeMethod, settings);
    if (fee > 0n) items.push({ kind: "bank-fee", amount: fee, method: p.method, ref: p.ref });
  }
  return appendEntries(db, d, rep, proposer, items, now);
}

/** Written before the entries themselves, so none is ever without its note. */
export function noteUnconfirmed(db: DB, rep: string, ref: string): void {
  db.prepare("INSERT OR IGNORE INTO toman_unconfirmed (ref, rep) VALUES (?, ?)").run(ref, lc(rep));
}

export function entriesOf(db: DB, rep: string): Entry[] {
  const rows = db.prepare("SELECT * FROM toman_ledger WHERE rep = ? ORDER BY seq").all(lc(rep)) as Row[];
  const signed = db
    .prepare("SELECT s.hash, s.signer FROM toman_ledger_signed s JOIN toman_ledger l ON l.hash = s.hash WHERE l.rep = ?")
    .all(lc(rep)) as { hash: string; signer: string }[];
  const by = new Map<string, string[]>();
  for (const s of signed) by.set(s.hash, [...(by.get(s.hash) ?? []), s.signer]);
  const paid = new Set(
    (db.prepare("SELECT tx_hash FROM toman_hawala_payments WHERE rep = ?").all(lc(rep)) as { tx_hash: string }[]).map((x) => `hawala:${x.tx_hash}`),
  );
  const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const facts = new Set<string>([
    ...(has("toman_purchases")
      ? (db.prepare("SELECT id FROM toman_purchases WHERE rep = ? AND ledger_done = 1").all(lc(rep)) as { id: string }[]).map((x) => `purchase:${x.id}`)
      : []),
    ...(has("toman_handovers")
      ? (db.prepare("SELECT id FROM toman_handovers WHERE to_rep = ? AND state = 'confirmed'").all(lc(rep)) as { id: string }[]).map((x) => `handover:${x.id}`)
      : []),
    // A large purchase's part the representative confirmed on chain (flow 4): its word, like a purchase.
    ...(has("toman_order_parts")
      ? (db.prepare("SELECT order_id, idx FROM toman_order_parts WHERE rep = ? AND direction = 'buy' AND booked = 1").all(lc(rep)) as { order_id: string; idx: number }[]).map(
          (x) => `orderin:${x.order_id}:${x.idx}`,
        )
      : []),
  ]);
  const unconfirmed = new Set((db.prepare("SELECT ref FROM toman_unconfirmed WHERE rep = ?").all(lc(rep)) as { ref: string }[]).map((x) => x.ref));
  return rows.map((x) => {
    const e = rowToEntry(x, by.get(x.hash as string) ?? []);
    if (unconfirmed.has(e.ref) && (e.kind === "receive" || e.kind === "pay")) e.unconfirmed = true;
    if (e.kind === "buy-with-hawala" && paid.has(e.ref)) e.onChain = true;
    if (facts.has(e.ref) && (e.ref.startsWith("purchase:") || e.ref.startsWith("orderin:") || e.kind === "receive")) e.fact = true;
    return e;
  });
}

/**
 * Record a co-signature (already verified by the caller) over `hashes`.
 * Every hash must be an entry of `rep`, and the signer one of its two sides.
 */
export function recordLedgerSignature(
  db: DB,
  rep: string,
  signer: string,
  hashes: string[],
  issuedAt: number,
  signature: string,
  now: number,
): { signed: string[]; counted: string[] } {
  const r = getRep(db, rep);
  if (!r) throw new EntryRefused("not a representative");
  return db.transaction(() => {
    const get = db.prepare("SELECT hash, sarraf FROM toman_ledger WHERE rep = ? AND hash = ?");
    for (const h of hashes) {
      const x = get.get(r.rep, lc(h)) as { hash: string; sarraf: string } | undefined;
      if (!x) throw new EntryRefused("not an entry of this representative");
      if (lc(signer) !== r.rep && lc(signer) !== x.sarraf) throw new EntryRefused("only the representative and the sarraf sign");
    }
    const sig = db
      .prepare("INSERT INTO toman_ledger_sigs (rep, signer, hashes, issued_at, signature, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(r.rep, lc(signer), JSON.stringify(hashes.map(lc)), issuedAt, signature, now);
    const mark = db.prepare("INSERT OR IGNORE INTO toman_ledger_signed (hash, signer, sig_id) VALUES (?, ?, ?)");
    for (const h of hashes) mark.run(lc(h), lc(signer), sig.lastInsertRowid);
    const counted = entriesOf(db, rep)
      .filter((e) => hashes.map(lc).includes(e.hash) && counts(e))
      .map((e) => e.hash);
    return { signed: hashes.map(lc), counted };
  })();
}

/**
 * An entry counts once both its representative and its sarraf have signed it. Buying
 * toman with hawala read on chain counts once the representative signed: the hawala
 * reaching the sarraf is its confirmation ("the debt falls when the hawala arrives").
 */
export const counts = (e: Entry) => e.fact === true || (e.signedBy.includes(e.rep) && (e.signedBy.includes(e.sarraf) || e.onChain === true));

export class LedgerTampered extends Error {
  constructor(public seq: number) {
    super(`toman ledger does not verify at entry ${seq}`);
  }
}

/** Every entry's hash recomputed from its content, and each chained to the one before. Throws at the first break. */
export function verifyChain(entries: Entry[], d: Deployment): void {
  let prev = GENESIS as string;
  let seq = 0;
  for (const e of entries) {
    if (e.seq !== ++seq || e.prevHash !== prev || hashOf(e, d) !== e.hash) throw new LedgerTampered(e.seq);
    prev = e.hash;
  }
}

/** The stored signature records, for an audit that re-verifies them all (async: smart accounts ask the chain). */
export function ledgerSignatures(db: DB, rep: string): { signer: string; hashes: string[]; issuedAt: number; signature: string }[] {
  return (db.prepare("SELECT signer, hashes, issued_at, signature FROM toman_ledger_sigs WHERE rep = ? ORDER BY id").all(lc(rep)) as Row[]).map((x) => ({
    signer: x.signer as string,
    hashes: JSON.parse(x.hashes as string),
    issuedAt: x.issued_at as number,
    signature: x.signature as string,
  }));
}

// =============================================================== figures

export interface AccountFigures {
  id: string;
  /** Toman in this account from the sarraf's records (counted entries). */
  balance: bigint;
  onItsWay: bigint;
  /** What this account's bank pool can still send today (shared with same-bank accounts). */
  canSendToday: bigint;
  sentToday: bigint;
  sentThisMonth: bigint;
  /** Sent today by each way of paying (the per-card / per-account method limits are per day). */
  sentTodayBy: Partial<Record<Method, bigint>>;
  /** Transfers received today by each way (five پل a day into one account), the ledger's and those still on their way in. */
  receivedTodayBy: Partial<Record<Method, number>>;
}

export type StopReason = "paused" | "limit-used-up" | "sent-limit-reached" | "holding-a-days-sending" | "ceiling" | "settle-overdue";

export interface Figures {
  /** نزد نماینده: everything the representative owes the sarraf. */
  held: bigint;
  /** در راه: کارتخوان money the bank has not paid in yet (until the next working day). */
  onItsWay: bigint;
  reserved: bigint;
  /** Sent to the sarraf / another representative, not yet confirmed. */
  handingOver: bigint;
  /** In receive-only accounts (or cash): not ready until moved and recorded. */
  notInPayingAccounts: bigint;
  sendableToday: bigint;
  /** آمادهٔ پرداخت: held − on its way − reserved − handing over − not in paying accounts, capped by sendableToday. */
  readyToPay: bigint;
  /** The same before today's sending cap: what later days may pay out (a large order's plan). */
  readyAllDays: bigint;
  /** The accounts as the splitter sees them (usage today and this month), removed ones' usage included. */
  bankAccounts: BankAccount[];
  /** Toman more the representative may receive now (0 = stop receiving). */
  receiveRoom: bigint;
  stopReceiving: StopReason | null;
  commissionEarned: bigint;
  bankFeesRepaid: bigint;
  /** Entries that do not count yet: waiting for one side's signature. */
  unsigned: number;
  accounts: AccountFigures[];
  settle: SettleState | null;
}

/**
 * How long past the due time the representative's own record of a handover
 * (or a hawala purchase) keeps them from being late while the sarraf has not
 * co-signed it: the design's 48 hours for a receiver to confirm. After that
 * only co-signed entries count, so a representative cannot stay "not late"
 * by recording handovers that never happened.
 */
export const SETTLE_CONFIRM_GRACE_S = 48 * 3600;

export interface SettleState {
  amount: bigint;
  due: number;
  /** Handed over or bought with hawala since the request, signed by the representative. */
  progress: bigint;
  /** The part of `progress` the sarraf has co-signed too. */
  confirmed: bigint;
  state: "open" | "done" | "overdue";
}

/** The settle request's state, from the ledger (the one rule fold() and checkTomanDeal() share). */
export function settleState(r: Rep, entries: Entry[], now: number): SettleState | null {
  if (!r.settle) return null;
  let progress = 0n;
  let confirmed = 0n;
  for (const e of entries) {
    if ((e.kind !== "handover-sent" && e.kind !== "buy-with-hawala") || e.createdAt < r.settle.at || !e.signedBy.includes(e.rep)) continue;
    progress += e.amount;
    if (counts(e)) confirmed += e.amount;
  }
  const { amount, due } = r.settle;
  // Done once co-signed; the representative's own record covers it only until due + the grace.
  const covered = confirmed >= amount || (progress >= amount && now <= due + SETTLE_CONFIRM_GRACE_S);
  const state = confirmed >= amount ? "done" : now > due && !covered ? "overdue" : "open";
  return { amount, due, progress, confirmed, state };
}

const max0 = (x: bigint) => (x > 0n ? x : 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * Fold the ledger into the figures. Verifies the chain first (throws
 * LedgerTampered). Balances use counted entries only; bank-limit usage uses
 * every recorded payment, signed or not (the money left the account either way).
 */
export function fold(
  r: Rep,
  entries: Entry[],
  /** All the representative's accounts, removed ones included (their usage still counts today). */
  accounts: RepAccount[],
  reserved: bigint,
  settings: TomanSettings,
  d: Deployment,
  now: number,
  /**
   * Toman that left (or is planned to leave) an account outside the ledger: a
   * QR sale's whole payment, the representative's own part included, from the
   * moment it is accepted. Counts against the bank limits only, never the debt.
   */
  extraUsage: AccountUsage[] = [],
): Figures {
  verifyChain(entries, d);
  const today = localDayOf(now, settings).day;
  const month = bankMonthOf(now, settings);
  let held = 0n;
  let commission = 0n;
  let fees = 0n;
  let unsigned = 0;
  const bal = new Map<string, bigint>();
  const way = new Map<string, bigint>();
  const handing = new Map<string, bigint>();
  const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
  const usage = new Map<string, { day: bigint; month: bigint; byMethod: Partial<Record<Method, bigint>>; recv: Partial<Record<Method, number>> }>();
  const use = (id: string) => {
    let u = usage.get(id);
    if (!u) usage.set(id, (u = { day: 0n, month: 0n, byMethod: {}, recv: {} }));
    return u;
  };

  for (const x of extraUsage) {
    if (!x.account) continue;
    if (x.dir === "in") {
      // A transfer into the account (flow 2's purchases not yet in the ledger, or sent back): the receive side's count.
      if (localDayOf(x.at, settings).day === today) use(x.account).recv[x.method] = (use(x.account).recv[x.method] ?? 0) + 1;
      continue;
    }
    if (x.amount <= 0n) continue;
    const u = use(x.account);
    if (bankMonthOf(x.at, settings) === month) u.month += x.amount;
    if (localDayOf(x.at, settings).day === today) {
      u.day += x.amount;
      u.byMethod[x.method] = (u.byMethod[x.method] ?? 0n) + x.amount;
    }
  }
  for (const e of entries) {
    // Usage: every recorded transfer out of an account, signed or not.
    if ((e.kind === "pay" || e.kind === "move" || e.kind === "handover-sent") && e.account) {
      const u = use(e.account);
      if (bankMonthOf(e.createdAt, settings) === month) u.month += e.amount;
      if (localDayOf(e.createdAt, settings).day === today) {
        u.day += e.amount;
        const m = e.method as Method;
        u.byMethod[m] = (u.byMethod[m] ?? 0n) + e.amount;
      }
    }
    if (e.kind === "receive" && e.account && localDayOf(e.createdAt, settings).day === today) {
      const u = use(e.account);
      const m = e.method as Method;
      u.recv[m] = (u.recv[m] ?? 0) + 1;
    }
    if (!counts(e)) {
      unsigned++;
      continue;
    }
    switch (e.kind) {
      case "receive":
        held += e.amount;
        add(bal, e.account, e.amount);
        if (e.method === "pos" && now < nextWorkingDayStart(e.createdAt, settings)) add(way, e.account, e.amount);
        break;
      case "pay":
        held -= e.amount;
        add(bal, e.account, -e.amount);
        break;
      case "commission":
        held -= e.amount;
        commission += e.amount;
        break;
      case "bank-fee":
        held -= e.amount;
        fees += e.amount;
        break;
      case "move":
        add(bal, e.account, -e.amount);
        add(bal, e.toAccount, e.amount);
        break;
      case "handover-sent":
        add(bal, e.account, -e.amount);
        add(handing, e.ref, e.amount);
        break;
      case "handover-confirmed":
        held -= e.amount;
        add(handing, e.ref, -e.amount);
        break;
      case "buy-with-hawala":
        held -= e.amount;
        break;
    }
  }

  const live = accounts.filter((a) => a.removedAt === null);
  const usedUp = r.usedUpDay === today;
  const bankAccounts: BankAccount[] = live.map((a) => {
    const u = usage.get(a.id);
    return {
      id: a.id,
      bank: a.bank,
      kind: a.kind,
      receives: a.receives,
      pays: a.pays && !usedUp,
      hasCard: a.hasCard,
      hasSheba: a.hasSheba,
      usage: { sentToday: u?.day ?? 0n, sentThisMonth: u?.month ?? 0n, sentTodayBy: u?.byMethod ?? {}, receivedTodayBy: u?.recv ?? {} },
    };
  });
  // Removed accounts' usage still counts against their bank pool today.
  for (const [id, u] of usage) {
    if (live.some((a) => a.id === id)) continue;
    const gone = accounts.find((a) => a.id === id);
    if (gone) bankAccounts.push({ id, bank: gone.bank, kind: gone.kind, receives: false, pays: false, usage: { sentToday: u.day, sentThisMonth: u.month } });
  }
  const cand = { id: r.rep, accounts: bankAccounts, limits: r.limits };
  const { todayLeft, dayCap } = sendRoom(cand, settings.bankLimits);
  const sendableToday = max0(todayLeft);

  let onItsWay = 0n;
  for (const v of way.values()) onItsWay += v;
  let handingOver = 0n;
  for (const v of handing.values()) handingOver += max0(v);
  let notInPaying = 0n;
  const paying = new Set(live.filter((a) => a.pays).map((a) => a.id));
  for (const [id, v] of bal) if (!paying.has(id)) notInPaying += max0(v - (way.get(id) ?? 0n));

  const readyAllDays = max0(held - onItsWay - reserved - handingOver - notInPaying);
  const readyToPay = min(readyAllDays, sendableToday);

  // Settle request: progress = toman handed over or bought with hawala since the request (signed or not:
  // the representative is not late because the receiver is slow to confirm).
  const settle = settleState(r, entries, now);

  let stop: StopReason | null = null;
  const room = receiveRoom({ id: r.rep, role: r.kind, accounts: bankAccounts, readyToPay, held, ceiling: r.ceiling, limits: r.limits }, settings.bankLimits);
  if (r.paused) stop = "paused";
  else if (usedUp) stop = "limit-used-up";
  else if (settle?.state === "overdue") stop = "settle-overdue";
  else if (todayLeft <= 0n) stop = "sent-limit-reached";
  else if (held >= dayCap) stop = "holding-a-days-sending";
  else if (held >= r.ceiling) stop = "ceiling";

  const accountFigures: AccountFigures[] = live.map((a) => {
    const one = sendRoom({ id: r.rep, accounts: bankAccounts.filter((b) => b.bank === a.bank && b.kind === a.kind), limits: r.limits }, settings.bankLimits);
    const u = usage.get(a.id);
    return {
      id: a.id,
      balance: bal.get(a.id) ?? 0n,
      onItsWay: way.get(a.id) ?? 0n,
      canSendToday: a.pays && !usedUp ? max0(one.todayLeft) : 0n,
      sentToday: u?.day ?? 0n,
      sentThisMonth: u?.month ?? 0n,
      sentTodayBy: { ...(u?.byMethod ?? {}) },
      receivedTodayBy: { ...(u?.recv ?? {}) },
    };
  });

  return {
    held,
    onItsWay,
    reserved,
    handingOver,
    notInPayingAccounts: notInPaying,
    sendableToday,
    readyToPay,
    readyAllDays,
    bankAccounts,
    receiveRoom: stop ? 0n : room,
    stopReceiving: stop,
    commissionEarned: commission,
    bankFeesRepaid: fees,
    unsigned,
    accounts: accountFigures,
    settle,
  };
}
/** One transfer out of (or, `dir: "in"`, into) an account that the ledger does not (yet) carry. */
export interface AccountUsage {
  account: string;
  amount: bigint;
  method: Method;
  at: number;
  /** "in": a receipt, counted on the receive side (five پل a day into one account); default "out". */
  dir?: "in" | "out";
}

/**
 * The bank-limit usage of a representative's QR sales (toman-sales.ts), which
 * the ledger cannot carry: the shop pays the WHOLE amount from one account, so
 * all of it uses that account's (and that person's bank's) limits —
 *  - sent (or further): the whole toman at the time it was sent, except the
 *    sarraf's part once the ledger has its "pay" entry (counted there);
 *  - still to pay (asking / accepted within its time / funded): the whole
 *    toman today, so two open sales cannot plan the same room twice.
 * The own part never enters the ledger: it is not the sarraf's toman and
 * earns no commission, but it is still a transfer from that account.
 */
export function saleUsageOf(db: DB, rep: string, now: number): AccountUsage[] {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_sales'").get();
  if (!has) return [];
  const rows = db
    .prepare(
      `SELECT account, method, toman, own_toman, ledger_done, state, answer_by, fund_by, sent_at, created_at FROM toman_sales
       WHERE rep = ? AND (sent_at >= ? OR state IN ('asking', 'accepted', 'funded'))`,
    )
    .all(lc(rep), now - 40 * DAY) as Row[];
  const out: AccountUsage[] = [];
  for (const x of rows) {
    const toman = BigInt(x.toman as string);
    const own = BigInt(x.own_toman as string);
    const method = x.method as Method;
    const account = x.account as string;
    if (x.sent_at !== null && x.sent_at !== undefined) {
      out.push({ account, method, at: x.sent_at as number, amount: x.ledger_done === 1 ? own : toman });
      continue;
    }
    const live =
      x.state === "funded" ||
      (x.state === "asking" && (x.answer_by as number | null) !== null && (x.answer_by as number) >= now) ||
      (x.state === "accepted" && (x.fund_by as number | null) !== null && (x.fund_by as number) >= now);
    if (live) out.push({ account, method, at: now, amount: toman });
  }
  return out;
}

/**
 * The bank-limit usage of a representative's flow-2 purchases (toman-purchases.ts)
 * that the ledger does not carry yet:
 *  - a transfer still on its way in (requested, held or marked paid): one receipt
 *    into its account today, so two open purchases cannot both take the fifth پل;
 *  - a transfer from another name that the representative sent back: the receipt
 *    it was, and the payment out it took (all payments out count toward the limits).
 * A finished purchase is the ledger's "receive" entry, counted there.
 */
export function purchaseUsageOf(db: DB, rep: string, now: number): AccountUsage[] {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_purchases'").get();
  if (!has) return [];
  const rows = db
    .prepare(
      `SELECT account, way, transfer_by, toman, state, answer_by, created_at, back_at, back_account, back_amount FROM toman_purchases
       WHERE rep = ? AND (back_at >= ? OR state IN ('requested', 'held', 'sent'))`,
    )
    .all(lc(rep), now - 40 * DAY) as Row[];
  const out: AccountUsage[] = [];
  for (const x of rows) {
    const method = (x.transfer_by as Method | null) ?? null;
    if (x.back_at !== null && x.back_at !== undefined) {
      if (method) out.push({ account: x.account as string, amount: 0n, method, at: x.back_at as number, dir: "in" });
      out.push({ account: x.back_account as string, amount: BigInt(x.back_amount as string), method: method ?? "card", at: x.back_at as number });
      continue;
    }
    if (x.way !== "transfer" || !method) continue;
    const live = x.state !== "requested" || ((x.answer_by as number | null) ?? 0) >= now;
    if (live) out.push({ account: x.account as string, amount: 0n, method, at: now, dir: "in" });
  }
  return out;
}

/** The figures for one representative, from the database. */
/**
 * `liveAt` is the real time, when `now` is a later day being planned: whether
 * another order's firm price still holds is a question about the real time,
 * not the planned day.
 */
export function figuresOf(db: DB, rep: string, settings: TomanSettings, d: Deployment, now: number, liveAt: number = now): Figures | undefined {
  const r = getRep(db, rep);
  if (!r) return undefined;
  return fold(r, entriesOf(db, rep), accountsOf(db, rep, true), reservedOf(db, rep, now) + orderReservedOf(db, rep, liveAt), settings, d, now, [
    ...saleUsageOf(db, rep, now),
    ...purchaseUsageOf(db, rep, now),
    ...orderUsageOf(db, rep, liveAt),
  ]);
}

/** Large-order parts (toman-orders.ts) still to come: quoted (within its time) or funded, not declined, not closed or booked. */
const LIVE_PART = `p.offer <> 'declined' AND p.booked = 0 AND p.closed = 0
  AND (o.state = 'funded' OR (o.state = 'quoted' AND o.quote_until >= ?))`;

/**
 * Toman a representative has promised to pay out in large sales (flow 3) and
 * not yet booked: reserved like an accepted QR sale, so ready-to-pay never
 * counts it twice. Released when the part is paid (the ledger then has it),
 * declined, or given back.
 */
export function orderReservedOf(db: DB, rep: string, now: number): bigint {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_order_parts'").get()) return 0n;
  const rows = db
    .prepare(`SELECT p.toman FROM toman_order_parts p JOIN toman_orders o ON o.id = p.order_id WHERE p.rep = ? AND p.direction = 'sell' AND ${LIVE_PART}`)
    .all(lc(rep), now) as { toman: string }[];
  return rows.reduce((s, x) => s + BigInt(x.toman), 0n);
}

/**
 * The bank-limit usage of a representative's large-order parts that the
 * ledger does not carry yet: a part it pays (flow 3) uses its sending
 * account's limits on its planned day (or when it was marked sent); a part a
 * customer pays into it (flow 4) is one receipt into that account on its day
 * (five پل a day). A booked part is the ledger's entry, counted there.
 */
export function orderUsageOf(db: DB, rep: string, now: number): AccountUsage[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_order_parts'").get()) return [];
  const rows = db
    .prepare(
      `SELECT p.direction, p.method, p.toman, p.from_account, p.to_account, p.pay_on, p.sent_at FROM toman_order_parts p JOIN toman_orders o ON o.id = p.order_id
       WHERE p.rep = ? AND p.booked = 0 AND ((${LIVE_PART}) OR (p.sent_at IS NOT NULL AND p.sent_at >= ?))`,
    )
    .all(lc(rep), now, now - 40 * DAY) as Row[];
  const out: AccountUsage[] = [];
  for (const x of rows) {
    // On its planned day; one planned for a day already past and not sent yet can still go today.
    const at = (x.sent_at as number | null) ?? Math.max(now, x.pay_on as number);
    const method = x.method as Method;
    if (x.direction === "sell") out.push({ account: x.from_account as string, amount: BigInt(x.toman as string), method, at });
    else out.push({ account: x.to_account as string, amount: 0n, method, at, dir: "in" });
  }
  return out;
}

// =============================================================== reservations

export function reservedOf(db: DB, rep: string, now: number): bigint {
  const rows = db
    .prepare("SELECT amount FROM toman_reservations WHERE rep = ? AND released_at IS NULL AND expires_at > ?")
    .all(lc(rep), now) as { amount: string }[];
  return rows.reduce((s, x) => s + BigInt(x.amount), 0n);
}

export function reserve(
  db: DB,
  rep: string,
  r: { amount: bigint; account: string; method: Method; auto: boolean; ttl: number },
  now: number,
): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO toman_reservations (id, rep, amount, account, method, auto, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, lc(rep), r.amount.toString(), r.account, r.method, r.auto ? 1 : 0, now, now + r.ttl);
  return id;
}

export function releaseReservation(db: DB, id: string, now: number): void {
  db.prepare("UPDATE toman_reservations SET released_at = ? WHERE id = ? AND released_at IS NULL").run(now, id);
}

/**
 * Automatic acceptances left today for one paying account and method (one
 * کارت به کارت and one پل by default). The design counts the account's first
 * payment by that method today, so an automatic acceptance the customer never
 * confirmed (lapsed, or ended without toman moving) gives its turn back: an
 * abandoned request cannot use up a shop's automatic acceptance for the day.
 */
export function autoAcceptLeft(db: DB, rep: string, account: string, method: Method, settings: TomanSettings, now: number): number {
  const allowed = method === "card" ? settings.autoAccept.card : method === "pol" ? settings.autoAccept.pol : 0;
  const start = now - ((now + settings.bankLimits.arrival.utcOffsetMinutes * 60) % DAY + DAY) % DAY;
  const sales = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_sales'").get();
  const used = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM toman_reservations r
         WHERE r.rep = ? AND r.account = ? AND r.method = ? AND r.auto = 1 AND r.created_at >= ?
           AND NOT (r.released_at IS NULL AND r.expires_at <= ?)
           ${sales ? "AND NOT EXISTS (SELECT 1 FROM toman_sales s WHERE s.reservation = r.id AND s.state IN ('declined', 'expired', 'returned'))" : ""}`,
      )
      .get(lc(rep), account, method, start, now) as { n: number }
  ).n;
  return Math.max(0, allowed - used);
}

export type SaleDecision =
  | { decision: "accept" }
  | { decision: "ask-representative"; fromOwn: bigint }
  | { decision: "refuse"; most: bigint };

/**
 * Flow 1 (a customer sells hawala at a representative): what happens to a
 * request for `toman` paid by `method` from one paying account.
 *   enough sarraf toman + first card/پل today → accepted at once
 *   enough, but that method was already used today → the representative decides
 *   not enough, but the shop offers its own → «از نماینده بپرس», the representative decides
 *   not enough, no own offer → refused, with the most they could sell here
 */
export function saleDecision(r: Rep, f: Figures, toman: bigint, autoLeft: number, accountCanSend: bigint): SaleDecision {
  if (r.paused || !r.open) return { decision: "refuse", most: 0n };
  const sendable = min(accountCanSend, f.readyToPay + r.ownOffer);
  if (toman > accountCanSend) return { decision: "refuse", most: max0(sendable) };
  if (toman <= f.readyToPay) return autoLeft > 0 ? { decision: "accept" } : { decision: "ask-representative", fromOwn: 0n };
  if (toman <= f.readyToPay + r.ownOffer) return { decision: "ask-representative", fromOwn: toman - f.readyToPay };
  return { decision: "refuse", most: max0(sendable) };
}

// =============================================================== settling

export class SettleRefused extends Error {}

/**
 * The sarraf asks for toman back: anything ready to pay above the working
 * amount (default: all of it). The representative has `settleWorkingDays`
 * working days; after that no new deals bring toman in to them.
 */
export function requestSettle(db: DB, rep: string, f: Figures, amount: bigint | undefined, settings: TomanSettings, now: number): { amount: bigint; due: number } {
  const r = getRep(db, rep);
  if (!r) throw new SettleRefused("not a representative");
  const above = max0(f.readyToPay - r.workingAmount);
  const ask = amount ?? above;
  if (ask <= 0n) throw new SettleRefused("nothing ready to pay above the working amount");
  if (ask > above) throw new SettleRefused(`at most ${above} toman can be asked for now`);
  const due = addWorkingDays(now, settings.settleWorkingDays, settings);
  db.prepare("UPDATE toman_reps SET settle_at = ?, settle_amount = ?, settle_due = ?, updated_at = ? WHERE rep = ?").run(now, ask.toString(), due, now, r.rep);
  return { amount: ask, due };
}

export function clearSettle(db: DB, rep: string, now: number): void {
  db.prepare("UPDATE toman_reps SET settle_at = NULL, settle_amount = NULL, settle_due = NULL, updated_at = ? WHERE rep = ?").run(now, lc(rep));
}

// =============================================================== deals and the check

export type DealDirection = "customer-sells" | "customer-buys";
export type DealStatus = "open" | "disputed" | "ended" | "cancelled";

export type DealRefusal =
  | "no-data-key"
  | "sarraf-not-certified"
  | "name-not-checked"
  | "name-void"
  | "per-deal"
  | "customer-7d"
  | "not-a-representative"
  | "representative-not-this-sarrafs"
  | "representative-paused"
  | "settle-overdue";

export interface DealCheckInput {
  customer: string;
  /** The deal's sarraf (the representative's, for a deal at a representative). */
  sarraf: string;
  rep?: string;
  /** USDT base units (6dp). */
  usdt: bigint;
  direction: DealDirection;
}

export interface DealCheckDeps {
  key: DataKey | null;
  settings: TomanSettings;
  /** MemberRegistry sarrafOf, from the indexed events (undefined = not a member). */
  homeOf: (account: string) => string | undefined;
  /** Certified now. */
  isCertified: (sarraf: string) => boolean;
  now: number;
}

export type DealCheck =
  | { ok: true; name: CheckedName; usedIn7d: bigint }
  | { ok: false; code: DealRefusal; message: string; most?: bigint };

type HomeDeps = Pick<DealCheckDeps, "homeOf" | "isCertified">;

/**
 * Why this customer can make no toman deal yet; null = they can. The other side
 * pays against the name the customer's own sarraf checked, and anybody can
 * become a sarraf: only a certified one's word counts.
 */
export function customerRefusal(db: DB, deps: HomeDeps, customer: string): { code: DealRefusal; message: string } | null {
  const home = deps.homeOf(customer);
  if (home && !deps.isCertified(home))
    return { code: "sarraf-not-certified", message: "your own sarraf is not certified now: toman deals open once it is" };
  const s = nameStatus(db, customer, home);
  if (s.void) return { code: "name-void", message: "your sarraf changed: your new sarraf must check your name again" };
  if (!s.checked) return { code: "name-not-checked", message: "your own sarraf must check your name before any toman deal" };
  return null;
}

/** The same for the customer's own screens, before they fill in a form. */
export function nameTerms(db: DB, deps: HomeDeps, customer: string): { checked: boolean; void: boolean; sarrafNotCertified: boolean } {
  const home = deps.homeOf(customer);
  const s = nameStatus(db, customer, home);
  return { checked: s.checked, void: s.void, sarrafNotCertified: !!home && !deps.isCertified(home) };
}

/** USDT in the customer's toman deals within the last 7 days (buy and sell together; cancelled ones do not count). */
export function customerUsed7d(db: DB, customer: string, now: number): bigint {
  const rows = db
    .prepare("SELECT usdt FROM toman_deals WHERE customer = ? AND status <> 'cancelled' AND created_at > ?")
    .all(lc(customer), now - WEEK) as { usdt: string }[];
  return rows.reduce((s, x) => s + BigInt(x.usdt), 0n);
}

/**
 * THE check before any toman deal (the later deal routes call it, then write
 * in the same synchronous block): the customer's name is checked by their own
 * certified sarraf (and still valid), the deal is within the per-deal and the 7-day
 * limits, and the representative (if any) is this sarraf's, not paused, and —
 * for a deal that brings toman in to them — not late to settle.
 */
export function checkTomanDeal(db: DB, deps: DealCheckDeps, q: DealCheckInput): DealCheck {
  if (!deps.key) return { ok: false, code: "no-data-key", message: "toman deals are off: the server has no data key" };
  const refused = customerRefusal(db, deps, q.customer);
  if (refused) return { ok: false, ...refused };
  const name = checkedName(db, deps.key, q.customer, deps.homeOf(q.customer));
  if (!name) return { ok: false, code: "name-not-checked", message: "your own sarraf must check your name before any toman deal" };
  const { perDeal, perCustomer7d } = deps.settings.deal;
  if (q.usdt <= 0n || q.usdt > perDeal) return { ok: false, code: "per-deal", message: "above the largest toman deal", most: perDeal };
  const used = customerUsed7d(db, q.customer, deps.now);
  if (used + q.usdt > perCustomer7d)
    return { ok: false, code: "customer-7d", message: "above your toman deals in 7 days", most: max0(perCustomer7d - used) };
  if (q.rep) {
    const r = getRep(db, q.rep);
    if (!r) return { ok: false, code: "not-a-representative", message: "not a representative" };
    // A shop must still be this sarraf's member; a branch (the sarraf's own account,
    // or one that is nobody's member) must not have joined another sarraf since.
    const repHome = deps.homeOf(r.rep);
    const stillHis = r.kind === "shop" ? repHome === r.sarraf : r.rep === r.sarraf || repHome === undefined || repHome === r.sarraf;
    if (r.sarraf !== lc(q.sarraf) || !stillHis)
      return { ok: false, code: "representative-not-this-sarrafs", message: "this representative does not work for that sarraf" };
    if (r.paused) return { ok: false, code: "representative-paused", message: "this representative is paused" };
    if (q.direction === "customer-buys" && r.settle && deps.now > r.settle.due && settleState(r, entriesOf(db, r.rep), deps.now)?.state === "overdue")
      return { ok: false, code: "settle-overdue", message: "this representative must settle with the sarraf before taking in more toman" };
  }
  return { ok: true, name, usedIn7d: used };
}

export interface SharedCard {
  /** 16 digits. */
  card?: string;
  /** IR + 24 digits. */
  sheba?: string;
  /** The cardholder's name as the customer gave it. */
  holder: string;
}

export function luhnOk(card: string): boolean {
  if (!/^\d{16}$/.test(card)) return false;
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    let d = Number(card[15 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function shebaOk(sheba: string): boolean {
  if (!/^IR\d{24}$/.test(sheba)) return false;
  const moved = sheba.slice(4) + "1827" + sheba.slice(2, 4); // I=18, R=27
  let r = 0;
  for (const ch of moved) r = (r * 10 + Number(ch)) % 97;
  return r === 1;
}

const cardAad = (id: string) => `card|${id}`;

export interface Deal {
  id: string;
  customer: string;
  sarraf: string;
  rep: string | null;
  direction: DealDirection;
  usdt: bigint;
  status: DealStatus;
  createdAt: number;
  endedAt: number | null;
  hasCard: boolean;
}

const rowToDeal = (x: Row): Deal => ({
  id: x.id as string,
  customer: x.customer as string,
  sarraf: x.sarraf as string,
  rep: (x.rep as string | null) ?? null,
  direction: x.direction as DealDirection,
  usdt: BigInt(x.usdt as string),
  status: x.status as DealStatus,
  createdAt: x.created_at as number,
  endedAt: (x.ended_at as number | null) ?? null,
  hasCard: typeof x.card_blob === "string",
});

/**
 * Check and record a toman deal in one synchronous block. The one card the
 * customer chose travels encrypted: the server keeps only the ciphertext.
 */
export function openDeal(db: DB, deps: DealCheckDeps, q: DealCheckInput & { card?: SharedCard; id?: string }): { ok: true; deal: Deal } | Extract<DealCheck, { ok: false }> {
  return db.transaction(() => {
    const c = checkTomanDeal(db, deps, q);
    if (!c.ok) return c;
    const id = q.id ?? randomUUID();
    const blob = q.card ? seal(deps.key, JSON.stringify(q.card), cardAad(id)) : null;
    db.prepare(
      `INSERT INTO toman_deals (id, customer, sarraf, rep, direction, usdt, status, created_at, card_blob) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(id, lc(q.customer), lc(q.sarraf), q.rep ? lc(q.rep) : null, q.direction, q.usdt.toString(), deps.now, blob);
    return { ok: true as const, deal: getDeal(db, id)! };
  })();
}

export function getDeal(db: DB, id: string): Deal | undefined {
  const x = db.prepare("SELECT * FROM toman_deals WHERE id = ?").get(id) as Row | undefined;
  return x && rowToDeal(x);
}

export function setDealStatus(db: DB, id: string, status: DealStatus, now: number): void {
  db.prepare("UPDATE toman_deals SET status = ?, ended_at = ? WHERE id = ?").run(status, status === "ended" || status === "cancelled" ? now : null, id);
}

/** The deal's card, decrypted, or null. Callers allow only the sarraf and the paying representative. */
export function dealCard(db: DB, key: DataKey | null, id: string): SharedCard | null {
  const x = db.prepare("SELECT card_blob FROM toman_deals WHERE id = ?").get(id) as { card_blob: string | null } | undefined;
  if (!x?.card_blob) return null;
  const plain = open(key, x.card_blob, cardAad(id));
  return plain === null ? null : (JSON.parse(plain) as SharedCard);
}

/** Average Gregorian month (365.2425 / 12 days): 12 of them are a year, not 360 days. */
export const AVG_MONTH_S = 2_629_746;

/** Delete shared cards (and, later, receipts) `receiptMonths` after a deal ended. A deal in dispute has not ended. */
export function purgeEnded(db: DB, settings: TomanSettings, now: number): number {
  const before = now - settings.receiptMonths * AVG_MONTH_S;
  return db
    .prepare("UPDATE toman_deals SET card_blob = NULL WHERE card_blob IS NOT NULL AND status IN ('ended','cancelled') AND ended_at <= ?")
    .run(before).changes;
}

/** A fingerprint already given as dispute evidence (toman-disputes.ts): a receipt is one use across every flow. */
export function heldAsEvidence(db: DB, hash: string): boolean {
  const t = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'toman_evidence'").get();
  return !!t && !!db.prepare("SELECT 1 FROM toman_evidence WHERE hash = ?").get(hash);
}
