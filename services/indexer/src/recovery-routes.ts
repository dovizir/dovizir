/**
 * Account recovery, off-chain side. The server holds NO recovery key: it can
 * only queue a request whose phone AND email were just proven with one-time
 * codes; a person (the maintainer) reviews it and signs
 * RecoveryModule.initiateDovizir with a dedicated wallet. The chain enforces the
 * account's opt-in, the 7-day wait, the owners' veto and the daily limit.
 *
 *   GET  /recovery/by-key/:addr          accounts that registered this backup key
 *   GET  /recovery/dovizir/config        is phone + email recovery offered here
 *   GET  /recovery/dovizir/contacts      own setup state                     (session)
 *   POST /recovery/dovizir/contacts/start    signed by the account: send both codes
 *   POST /recovery/dovizir/contacts/confirm  both codes → store keyed hashes
 *   POST /recovery/dovizir/contacts/remove   signed by the account
 *   POST /recovery/dovizir/start         lost phone: phone + email → codes
 *   POST /recovery/dovizir/request       both codes + the new passkey → ticket
 *   GET  /recovery/dovizir/status        header x-recovery-ticket
 *   GET  /recovery/dovizir/queue         (session: maintainer or recovery signer)
 *   POST /recovery/dovizir/reject        (same)
 *
 * Phone numbers and emails are never written to disk: only HMACs. While a
 * request is open they are held in MEMORY to send the "recovery started" alert
 * (a restart drops them; push alerts and the chain do not depend on them).
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  buildRecoveryContactsTypedData,
  contactsDigest,
  normalizeEmail,
  normalizePhone,
  RECOVERY_CONTACTS_TTL_SECONDS,
  type TypedDataVerifier,
} from "@dovizir/sdk";
import { getLastBlock, type DB } from "./db.js";
import { consumeOnce, initAuthSchema, verifySigned } from "./auth.js";
import { handleOfAccount, initDirectorySchema } from "./directory.js";
import type { CodeSender, MessageKind } from "./code-sender.js";
import type { Notifier } from "./push.js";

export const CODE_TTL_S = 600;
export const CODE_ATTEMPTS = 5;
/** Open requests nobody acted on are dropped after this long. */
export const REQUEST_TTL_S = 14 * 86400;
/** ...except one already signed on chain and not yet completed: kept this long. */
export const STARTED_TTL_S = 3 * REQUEST_TTL_S;
export const MAX_OPEN_REQUESTS = 200;
/** Requests asked of the chain at a time; the queue shows at least this many that wait, if there are. */
const QUEUE_PAGE = 50;
/** [per hour, per day] */
export const LIMITS = {
  account: [3, 6],
  contact: [3, 6],
  ip: [10, 30],
  lookupIp: [30, 200],
} as const;
export const DEFAULT_SENDS_PER_DAY = 500;
/**
 * Anybody can become a sarraf and add members. While a sarraf has never been
 * certified, its members do not spend the limits others need: their messages and
 * open requests have small ones of their own, a fifth of the normal size for all
 * such sarrafs together and (messages) a 25th for each.
 */
export const NEWCOMER_SHARE = { all: 5, sarraf: 25 };

const ZERO = "0x0000000000000000000000000000000000000000";

export function initRecoverySchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_contacts (
      account    TEXT PRIMARY KEY,
      phone_hash TEXT NOT NULL,
      email_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (phone_hash, email_hash)
    );
    CREATE TABLE IF NOT EXISTS recovery_challenges (
      id         TEXT PRIMARY KEY,
      purpose    TEXT NOT NULL,           -- 'set' | 'recover'
      account    TEXT,                    -- NULL: the contacts match nobody
      phone_hash TEXT NOT NULL,
      email_hash TEXT NOT NULL,
      phone_code TEXT NOT NULL,           -- HMAC of the code
      email_code TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_limits (bucket TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS recovery_limits_bucket ON recovery_limits (bucket, at);
    CREATE TABLE IF NOT EXISTS recovery_requests (
      id          TEXT PRIMARY KEY,
      ticket_hash TEXT NOT NULL,
      account     TEXT NOT NULL,
      x           TEXT NOT NULL,
      y           TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      rejected    INTEGER NOT NULL DEFAULT 0,
      started     INTEGER NOT NULL DEFAULT 0,  -- seen on chain
      since_block INTEGER NOT NULL DEFAULT 0   -- only a later chain start is this request's
    );
  `);
}

export interface ModuleRequest {
  x: string;
  y: string;
  readyAt: number;
  started: boolean;
}

/** The chain reads this needs. A throw = unknown: nothing is sent or queued. */
export interface RecoveryChain {
  optedIn(account: string): Promise<boolean>;
  signer(): Promise<string | null>;
  dovizirRequest(account: string): Promise<ModuleRequest>;
  sarrafRequest(account: string): Promise<ModuleRequest>;
  /** Is (x, y) a passkey owner of the account? */
  isOwnerKey(account: string, x: string, y: string): Promise<boolean>;
}

export interface RecoveryDeps {
  db: DB;
  chainId: number;
  guard: string;
  moduleAddress: string;
  verifier: TypedDataVerifier;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  /** DIRECTORY_PEPPER; "" = contacts off. */
  pepper: string;
  sender: CodeSender | null;
  chain: RecoveryChain;
  /** May this account have codes sent for it (an approved member or certified sarraf)? */
  eligible: (account: string) => Promise<boolean>;
  /**
   * The account's sarraf (its last one, if it left; itself, if it has none) when
   * that one has never been certified: whose small budget pays for the messages.
   * Null = the daily budget.
   */
  newSarrafOf: (account: string) => string | null;
  maintainer: () => Promise<string | null>;
  sarrafOf: (account: string) => Promise<string>;
  notify?: Notifier;
  sendsPerDay?: number;
  now?: () => number;
  log?: (m: string) => void;
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const signature = z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/);
const code = z.string().regex(/^\d{6}$/);
const contact = z.string().min(3).max(200);
const signed = z.object({ account: address, issuedAt: z.number().int(), signature });

export interface RecoveryRoutes {
  /** After each sync: tell the contacts that a recovery started, drop stale requests. */
  tick(): Promise<void>;
}

export function registerRecoveryRoutes(app: FastifyInstance, deps: RecoveryDeps): RecoveryRoutes {
  const { db } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const log = deps.log ?? (() => {});
  initRecoverySchema(db);
  initAuthSchema(db);
  initDirectorySchema(db);

  /**
   * Did the chain ever start this exact request? Asked of the indexed events: a
   * start vetoed between two looks at the chain would otherwise read as
   * "still waiting for review".
   */
  const wasStarted = (r: { account: string; x: string; y: string; since_block: number }) =>
    !!db
      .prepare(
        `SELECT 1 FROM events WHERE contract = 'recoveryModule' AND event = 'DovizirRecoveryInitiated'
           AND lower(json_extract(args, '$.account')) = ? AND json_extract(args, '$.x') = ?
           AND json_extract(args, '$.y') = ? AND block_number > ?`,
      )
      // The same phone may ask again after a veto, with the same key.
      .get(r.account, r.x, r.y, r.since_block);
  /** request id → contacts, memory only. */
  const contactsOf = new Map<string, { phone: string; email: string }>();
  const mac = (s: string) => createHmac("sha256", deps.pepper).update(`recovery:${s}`).digest("hex");
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const enabled = () => !!deps.sender && !!deps.pepper && deps.moduleAddress !== ZERO;
  const off = (reply: FastifyReply) => reply.code(503).send({ error: "phone and email recovery is not available here" });
  const limited = (reply: FastifyReply) => reply.code(429).send({ error: "too many tries, wait and try again" });
  const bad = (reply: FastifyReply) => reply.code(400).send({ error: "bad request" });
  const wrong = (reply: FastifyReply) => reply.code(401).send({ error: "wrong or expired code" });

  type Buckets = Array<[string, readonly [number, number] | readonly number[]]>;
  const hasRoom = (buckets: Buckets): boolean => {
    const t = now();
    const count = db.prepare(`SELECT COUNT(*) AS n FROM recovery_limits WHERE bucket = ? AND at > ?`);
    return buckets.every(
      ([bucket, [hour, day]]) =>
        (count.get(bucket, t - 3600) as { n: number }).n < hour! && (count.get(bucket, t - 86_400) as { n: number }).n < day!,
    );
  };
  /** Spend one unit from every bucket, or none. */
  const spend = (buckets: Buckets): boolean =>
    db.transaction(() => {
      const t = now();
      db.prepare(`DELETE FROM recovery_limits WHERE at <= ?`).run(t - 86_400);
      if (!hasRoom(buckets)) return false;
      const add = db.prepare(`INSERT INTO recovery_limits (bucket, at) VALUES (?, ?)`);
      for (const [bucket] of buckets) add.run(bucket, t);
      return true;
    })();

  /** Whose daily budget pays for a message about `account`. */
  const budgetOf = (account: string): Buckets => {
    const cap = deps.sendsPerDay ?? DEFAULT_SENDS_PER_DAY;
    const part = (n: number) => [Math.ceil(cap / n), Math.ceil(cap / n)];
    const sarraf = deps.newSarrafOf(account);
    if (!sarraf) return [["sends", part(1)]];
    return [["sends:new", part(NEWCOMER_SHARE.all)], [`sends:${sarraf}`, part(NEWCOMER_SHARE.sarraf)]];
  };

  /** The provider bill's ceiling: counted per message actually sent. */
  const send = async (account: string, channel: "sms" | "email", to: string, kind: MessageKind, c?: string) => {
    if (!spend(budgetOf(account))) return log("[recovery] daily send cap reached");
    try {
      await deps.sender!.send({ channel, to, kind, ...(c ? { code: c } : {}) });
    } catch (e) {
      log(`[recovery] ${channel} send failed: ${(e as Error).name}`);
    }
  };

  function newChallenge(purpose: "set" | "recover", account: string | null, phone: string, email: string) {
    const id = randomBytes(16).toString("hex");
    const codes = [0, 1].map(() => String(randomInt(1_000_000)).padStart(6, "0")) as [string, string];
    db.prepare(`DELETE FROM recovery_challenges WHERE expires_at <= ?`).run(now());
    db.prepare(
      `INSERT INTO recovery_challenges (id, purpose, account, phone_hash, email_hash, phone_code, email_code, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, purpose, account, mac(phone), mac(email), mac(`${id}:${codes[0]}`), mac(`${id}:${codes[1]}`), now() + CODE_TTL_S);
    return { id, codes };
  }

  /**
   * Both codes of one challenge. Every try counts BEFORE the comparison; success
   * consumes it. Returns the row, or null (no detail about which half was wrong).
   */
  function redeem(id: string, purpose: "set" | "recover", phone: string, email: string, pc: string, ec: string) {
    return db.transaction(() => {
      const row = db
        .prepare(`SELECT * FROM recovery_challenges WHERE id = ? AND purpose = ? AND expires_at > ?`)
        .get(id, purpose, now()) as
        | { account: string | null; phone_hash: string; email_hash: string; phone_code: string; email_code: string; attempts: number }
        | undefined;
      if (!row || row.attempts >= CODE_ATTEMPTS) return null;
      db.prepare(`UPDATE recovery_challenges SET attempts = attempts + 1 WHERE id = ?`).run(id);
      const ok = [
        same(row.phone_hash, mac(phone)),
        same(row.email_hash, mac(email)),
        same(row.phone_code, mac(`${id}:${pc}`)),
        same(row.email_code, mac(`${id}:${ec}`)),
      ].every(Boolean);
      if (!ok || !row.account) return null;
      db.prepare(`DELETE FROM recovery_challenges WHERE id = ?`).run(id);
      return row as typeof row & { account: string };
    })();
  }

  /** The account's own, fresh, single-use signature over this exact change. */
  async function accountSigned(
    b: { account: string; issuedAt: number; signature: string },
    action: "set" | "remove",
    digest: `0x${string}`,
  ): Promise<boolean> {
    if (Math.abs(now() - b.issuedAt) > RECOVERY_CONTACTS_TTL_SECONDS) return false;
    const typed = buildRecoveryContactsTypedData(
      { account: b.account as `0x${string}`, action, contacts: digest, issuedAt: BigInt(b.issuedAt) },
      deps.chainId,
      deps.guard as `0x${string}`,
    );
    if (!(await verifySigned(deps.verifier, b.account, typed, b.signature))) return false;
    return consumeOnce(db, typed, b.issuedAt + RECOVERY_CONTACTS_TTL_SECONDS, now());
  }

  // ------------------------------------------------------------ backup keys

  app.get("/recovery/by-key/:addr", async (req, reply) => {
    const p = address.safeParse((req.params as { addr: string }).addr);
    if (!p.success) return bad(reply);
    if (!spend([[`key:${req.ip}`, LIMITS.lookupIp]])) return limited(reply);
    // Public chain data: the module only accepts a record signed by the key itself.
    const rows = db
      .prepare(`SELECT args FROM events WHERE contract = 'recoveryModule' AND event = 'BackupKeySet' ORDER BY block_number, log_index`)
      .all() as { args: string }[];
    const latest = new Map<string, string>();
    for (const r of rows) {
      const a = JSON.parse(r.args) as { account: string; kind: string; key: string };
      latest.set(`${a.account.toLowerCase()}:${a.kind}`, a.key.toLowerCase());
    }
    const key = p.data.toLowerCase();
    const accounts = [...latest].filter(([, k]) => k === key).map(([id]) => ({ account: id.split(":")[0], kind: Number(id.split(":")[1]) }));
    return { accounts };
  });

  // ------------------------------------------------------------------ setup

  app.get("/recovery/dovizir/config", async () => ({
    available: enabled() && !!(await deps.chain.signer().catch(() => null)),
  }));

  app.get("/recovery/dovizir/contacts", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send({ error: "sign in first" });
    const row = db.prepare(`SELECT updated_at FROM recovery_contacts WHERE account = ?`).get(who) as
      | { updated_at: number }
      | undefined;
    return { set: !!row, updatedAt: row?.updated_at ?? null };
  });

  app.post("/recovery/dovizir/contacts/start", async (req, reply) => {
    if (!enabled()) return off(reply);
    const b = signed.extend({ phone: contact, email: contact }).safeParse(req.body);
    if (!b.success) return bad(reply);
    const phone = normalizePhone(b.data.phone);
    const email = normalizeEmail(b.data.email);
    if (!phone || !email) return reply.code(400).send({ error: "enter the phone as +countrycode… and a valid email" });
    const account = b.data.account.toLowerCase();
    if (!(await accountSigned(b.data, "set", contactsDigest(phone, email))))
      return reply.code(401).send({ error: "signature does not match" });
    let ok: boolean;
    try {
      ok = await deps.eligible(account);
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    // Codes go to any number typed here, so only known accounts may ask.
    if (!ok) return reply.code(403).send({ error: "members and sarrafs only" });
    if (
      !hasRoom(budgetOf(account)) || // say so, rather than wait for a code that never comes
      !spend([
        [`acct:${account}`, LIMITS.account],
        [`phone:${mac(phone)}`, LIMITS.contact],
        [`email:${mac(email)}`, LIMITS.contact],
        [`ip:${req.ip}`, LIMITS.ip],
      ])
    )
      return limited(reply);
    const c = newChallenge("set", account, phone, email);
    void send(account, "sms", phone, "setup-code", c.codes[0]);
    void send(account, "email", email, "setup-code", c.codes[1]);
    return { challenge: c.id };
  });

  app.post("/recovery/dovizir/contacts/confirm", async (req, reply) => {
    if (!enabled()) return off(reply);
    const b = z
      .object({ challenge: z.string().max(64), phone: contact, email: contact, phoneCode: code, emailCode: code })
      .safeParse(req.body);
    if (!b.success) return bad(reply);
    const phone = normalizePhone(b.data.phone);
    const email = normalizeEmail(b.data.email);
    if (!phone || !email) return bad(reply);
    const row = redeem(b.data.challenge, "set", phone, email, b.data.phoneCode, b.data.emailCode);
    if (!row) return wrong(reply);
    db.transaction(() => {
      // One account per pair; a pair moved here tells the account that lost it.
      const prior = db
        .prepare(`SELECT account FROM recovery_contacts WHERE phone_hash = ? AND email_hash = ? AND account <> ?`)
        .get(row.phone_hash, row.email_hash, row.account) as { account: string } | undefined;
      if (prior) {
        db.prepare(`DELETE FROM recovery_contacts WHERE account = ?`).run(prior.account);
        deps.notify?.(prior.account, "recovery-contacts");
      }
      db.prepare(
        `INSERT INTO recovery_contacts (account, phone_hash, email_hash, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(account) DO UPDATE SET phone_hash = excluded.phone_hash, email_hash = excluded.email_hash,
           updated_at = excluded.updated_at`,
      ).run(row.account, row.phone_hash, row.email_hash, now());
    })();
    deps.notify?.(row.account, "recovery-contacts");
    return { ok: true };
  });

  app.post("/recovery/dovizir/contacts/remove", async (req, reply) => {
    const b = signed.safeParse(req.body);
    if (!b.success) return bad(reply);
    if (!(await accountSigned(b.data, "remove", `0x${"00".repeat(32)}`)))
      return reply.code(401).send({ error: "signature does not match" });
    const account = b.data.account.toLowerCase();
    db.prepare(`DELETE FROM recovery_contacts WHERE account = ?`).run(account);
    db.prepare(`DELETE FROM recovery_requests WHERE account = ?`).run(account);
    deps.notify?.(account, "recovery-contacts");
    return { ok: true };
  });

  // --------------------------------------------------------------- recovery

  app.post("/recovery/dovizir/start", async (req, reply) => {
    if (!enabled()) return off(reply);
    const b = z.object({ phone: contact, email: contact }).safeParse(req.body);
    if (!b.success) return bad(reply);
    const phone = normalizePhone(b.data.phone);
    const email = normalizeEmail(b.data.email);
    if (!phone || !email) return reply.code(400).send({ error: "enter the phone as +countrycode… and a valid email" });
    // Same limits, same answer, whether or not anyone registered these.
    if (!spend([[`rec:${mac(phone)}:${mac(email)}`, LIMITS.contact], [`ip:${req.ip}`, LIMITS.ip]])) return limited(reply);
    const row = db
      .prepare(`SELECT account FROM recovery_contacts WHERE phone_hash = ? AND email_hash = ?`)
      .get(mac(phone), mac(email)) as { account: string } | undefined;
    const c = newChallenge("recover", row?.account ?? null, phone, email);
    // Off the request path, so timing says nothing either.
    if (row)
      void deps.chain
        .optedIn(row.account)
        .then(async (on) => {
          if (!on) return;
          await send(row.account, "sms", phone, "recover-code", c.codes[0]);
          await send(row.account, "email", email, "recover-code", c.codes[1]);
        })
        .catch(() => log("[recovery] could not read the opt-in"));
    return { challenge: c.id };
  });

  app.post("/recovery/dovizir/request", async (req, reply) => {
    if (!enabled()) return off(reply);
    const b = z
      .object({ challenge: z.string().max(64), phone: contact, email: contact, phoneCode: code, emailCode: code, x: bytes32, y: bytes32 })
      .safeParse(req.body);
    if (!b.success) return bad(reply);
    const phone = normalizePhone(b.data.phone);
    const email = normalizeEmail(b.data.email);
    if (!phone || !email) return bad(reply);
    const row = redeem(b.data.challenge, "recover", phone, email, b.data.phoneCode, b.data.emailCode);
    if (!row) return wrong(reply);
    let on: boolean;
    try {
      on = await deps.chain.optedIn(row.account);
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    if (!on) return wrong(reply);
    // Members of never-certified sarrafs have their own, smaller part of the list too.
    const isNew = (account: string) => !!deps.newSarrafOf(account);
    const open = db.prepare(`SELECT account FROM recovery_requests WHERE rejected = 0 AND account <> ?`).all(row.account) as { account: string }[];
    const alike = open.filter((r) => isNew(r.account) === isNew(row.account)).length;
    if (alike >= (isNew(row.account) ? MAX_OPEN_REQUESTS / NEWCOMER_SHARE.all : MAX_OPEN_REQUESTS)) return limited(reply);
    const id = randomBytes(12).toString("hex");
    const ticket = randomBytes(32).toString("hex");
    db.transaction(() => {
      db.prepare(`DELETE FROM recovery_requests WHERE account = ?`).run(row.account);
      db.prepare(
        `INSERT INTO recovery_requests (id, ticket_hash, account, x, y, created_at, since_block) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        mac(ticket),
        row.account,
        b.data.x.toLowerCase(),
        b.data.y.toLowerCase(),
        now(),
        Number(getLastBlock(db, 0n)),
      );
    })();
    contactsOf.set(id, { phone, email });
    deps.notify?.(row.account, "recovery");
    void send(row.account, "sms", phone, "recovery-requested");
    void send(row.account, "email", email, "recovery-requested");
    return { ticket };
  });

  app.get("/recovery/dovizir/status", async (req, reply) => {
    const ticket = String(req.headers["x-recovery-ticket"] ?? "");
    if (!/^[0-9a-f]{64}$/.test(ticket)) return bad(reply);
    const r = db.prepare(`SELECT * FROM recovery_requests WHERE ticket_hash = ?`).get(mac(ticket)) as RequestRow | undefined;
    if (!r) return { state: "gone" };
    if (r.rejected) return { state: "rejected" };
    try {
      if (await deps.chain.isOwnerKey(r.account, r.x, r.y)) return { state: "done", account: r.account };
      const q = await deps.chain.dovizirRequest(r.account);
      if (q.readyAt && q.x === r.x && q.y === r.y) return { state: "started", account: r.account, readyAt: q.readyAt };
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    return { state: r.started || wasStarted(r) ? "cancelled" : "review", account: r.account };
  });

  // ----------------------------------------------------------------- review

  async function reviewer(req: { headers: Record<string, unknown> }): Promise<string | null> {
    const who = deps.reader(req);
    if (!who) return null;
    const [m, s] = await Promise.all([deps.maintainer().catch(() => null), deps.chain.signer().catch(() => null)]);
    return who === m?.toLowerCase() || who === s?.toLowerCase() ? who : null;
  }

  app.get("/recovery/dovizir/queue", async (req, reply) => {
    if (!(await reviewer(req))) return reply.code(403).send({ error: "maintainer or recovery key only" });
    const rows = db.prepare(`SELECT * FROM recovery_requests WHERE rejected = 0 ORDER BY created_at, id LIMIT ?`).all(MAX_OPEN_REQUESTS) as RequestRow[];
    const read = (page: RequestRow[]) => Promise.all(
      page.map(async (r) => {
        const [optedIn, dovizir, sarrafReq, done, sarraf] = await Promise.all([
          deps.chain.optedIn(r.account),
          deps.chain.dovizirRequest(r.account),
          deps.chain.sarrafRequest(r.account),
          deps.chain.isOwnerKey(r.account, r.x, r.y),
          deps.sarrafOf(r.account),
        ]);
        const contacts = db.prepare(`SELECT updated_at FROM recovery_contacts WHERE account = ?`).get(r.account) as
          | { updated_at: number }
          | undefined;
        return {
          id: r.id,
          account: r.account,
          handle: handleOfAccount(db, r.account),
          x: r.x,
          y: r.y,
          createdAt: r.created_at,
          contactsUpdatedAt: contacts?.updated_at ?? null,
          sarraf: sarraf === ZERO ? null : sarraf,
          optedIn,
          done,
          startedReadyAt: dovizir.x === r.x && dovizir.y === r.y ? dovizir.readyAt || null : null,
          cancelled: !done && !(dovizir.x === r.x && dovizir.y === r.y) && (!!r.started || wasStarted(r)),
          sarrafRequestReadyAt: sarrafReq.readyAt || null,
        };
      }),
    );
    // Only the chain knows which are done or cancelled; those do not use up the room of the ones still waiting.
    const requests: Awaited<ReturnType<typeof read>> = [];
    try {
      for (let i = 0; i < rows.length && requests.filter((r) => !r.done && !r.cancelled).length < QUEUE_PAGE; i += QUEUE_PAGE)
        requests.push(...(await read(rows.slice(i, i + QUEUE_PAGE))));
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    return { requests };
  });

  app.post("/recovery/dovizir/reject", async (req, reply) => {
    if (!(await reviewer(req))) return reply.code(403).send({ error: "maintainer or recovery key only" });
    const b = z.object({ id: z.string().max(64) }).safeParse(req.body);
    if (!b.success) return bad(reply);
    const n = db.prepare(`UPDATE recovery_requests SET rejected = 1 WHERE id = ?`).run(b.data.id).changes;
    contactsOf.delete(b.data.id);
    return n ? { ok: true } : reply.code(404).send({ error: "no such request" });
  });

  return {
    async tick() {
      const waiting = db.prepare(`SELECT * FROM recovery_requests WHERE rejected = 0 AND started = 0`).all() as RequestRow[];
      for (const r of waiting) {
        const q = await deps.chain.dovizirRequest(r.account).catch(() => null);
        if (!q?.readyAt || q.x !== r.x || q.y !== r.y) continue;
        db.prepare(`UPDATE recovery_requests SET started = 1 WHERE id = ?`).run(r.id);
        const c = contactsOf.get(r.id);
        contactsOf.delete(r.id);
        if (c && deps.sender) {
          await send(r.account, "sms", c.phone, "recovery-started");
          await send(r.account, "email", c.email, "recovery-started");
        }
      }
      // Expiry comes AFTER the start check. A request signed on chain still has
      // the 7-day wait and the last step ahead of it: it stays until it is done
      // (with a hard stop), or the reviewer loses the button that completes it
      // and the person's ticket reads "gone".
      const old = db
        .prepare(`SELECT * FROM recovery_requests WHERE started = 1 AND created_at <= ?`)
        .all(now() - REQUEST_TTL_S) as RequestRow[];
      for (const r of old) {
        if (await deps.chain.isOwnerKey(r.account, r.x, r.y).catch(() => false))
          db.prepare(`DELETE FROM recovery_requests WHERE id = ?`).run(r.id);
      }
      db.prepare(`DELETE FROM recovery_requests WHERE (started = 0 AND created_at <= ?) OR created_at <= ?`).run(
        now() - REQUEST_TTL_S,
        now() - STARTED_TTL_S,
      );
    },
  };
}

interface RequestRow {
  id: string;
  account: string;
  x: string;
  y: string;
  created_at: number;
  rejected: number;
  started: number;
  since_block: number;
}
