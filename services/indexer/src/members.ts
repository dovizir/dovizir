/**
 * The desk's approval queue: a new account (passkey smart account) asks its
 * chosen sarraf to approve it; the desk approves ON-CHAIN (addMember, or
 * addMemberWithConsent while it is not certified) and the
 * queue entry then disappears (the UI filters by MemberRegistry.isMember).
 * Signatures are verified through the chain (ERC-1271 / ERC-6492 / ECDSA).
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { eventsOf, getLastBlock, type DB } from "./db.js";
import type { Notifier } from "./push.js";
import { consumeOnce, initAuthSchema, verifySigned } from "./auth.js";
import { tokenBucket } from "./rate-limit.js";
import { ipKey } from "./sarraf-requests.js";
import {
  buildShopMarkTypedData,
  buildDeskAccessTypedData,
  buildJoinRequestTypedData,
  DESK_ACCESS_TTL_SECONDS,
  type TypedDataVerifier,
} from "@dovizir/sdk";

export function initMembersSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS join_requests (
      account   TEXT NOT NULL,
      sarraf    TEXT NOT NULL,
      name      TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      signature TEXT,
      consent_deadline  INTEGER,
      consent_signature TEXT,
      seen_block INTEGER,            -- the last block read when it came
      PRIMARY KEY (account, sarraf)
    );
    CREATE TABLE IF NOT EXISTS shop_marks (
      member     TEXT PRIMARY KEY,
      sarraf     TEXT NOT NULL,
      shop       INTEGER NOT NULL,
      issued_at  INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  // Queues from before the desk checked signatures itself (NULL = unverifiable).
  const cols = db.prepare(`PRAGMA table_info(join_requests)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === "signature")) db.exec(`ALTER TABLE join_requests ADD COLUMN signature TEXT`);
  if (!cols.some((c) => c.name === "consent_signature")) {
    db.exec(`ALTER TABLE join_requests ADD COLUMN consent_deadline INTEGER`);
    db.exec(`ALTER TABLE join_requests ADD COLUMN consent_signature TEXT`);
  }
  if (!cols.some((c) => c.name === "seen_block")) {
    db.exec(`ALTER TABLE join_requests ADD COLUMN seen_block INTEGER`);
    db.prepare(`UPDATE join_requests SET seen_block = ?`).run(Number(getLastBlock(db, 0n)));
  }
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const signature = z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/);
const joinBody = z.object({
  request: z.object({
    account: address,
    sarraf: address,
    name: z.string().trim().min(1).max(64),
    issuedAt: z.union([z.string().regex(/^\d{1,12}$/), z.number().int()]),
  }),
  signature,
  // The account's JoinSarraf consent, which a sarraf without a certification
  // needs to add it. Only carried here: the MemberRegistry checks it.
  consent: z.object({ deadline: z.union([z.string().regex(/^\d{1,12}$/), z.number().int().positive()]), signature }).optional(),
});
const accessBody = z.object({
  access: z.object({
    sarraf: address,
    purpose: z.literal("members-queue"),
    issuedAt: z.union([z.string().regex(/^\d{1,12}$/), z.number().int()]),
  }),
  signature,
  dismiss: address.optional(),
});

/** Nobody answered: the request, and the name in it, go after this long. */
export const JOIN_REQUEST_TTL_SECONDS = 30 * 86400;
/** POST /members/join per client IP. Many customers share one carrier address, so this is not tight. */
const JOIN_PER_IP = { burst: 10, perSecond: 10 / 3600 };
/** Waiting requests, per sarraf and in all: a desk can still work through its queue, and a flood cannot fill the disk. */
const MAX_WAITING_PER_SARRAF = 200;
/** Made-up sarrafs cost nothing, so this total must not close the queue of one that has deposited. */
const MAX_WAITING = 20_000;

/**
 * Databases whose write-ahead log holds no deleted request. A deleted row is
 * overwritten in the database file (secure_delete), but earlier copies of its
 * page stay in the log until the log is emptied. A new process empties it once.
 */
const logEmptied = new WeakSet<DB>();

function emptyLog(db: DB): void {
  const wait = db.pragma("busy_timeout", { simple: true });
  db.pragma("busy_timeout = 0"); // a backup may be reading: try again at the next purge, do not hold the server up
  try {
    const [r] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
    if (r.busy === 0) logEmptied.add(db);
  } finally {
    db.pragma(`busy_timeout = ${wait}`);
  }
}

/**
 * Forget join requests that are over: the sarraf added the account (by the
 * chain's events; the desk app also dismisses, but may be closed before it
 * can), or 30 days passed. Added since the request came is enough: the account
 * may have left again. Then empties the log, also after a dismissal. Returns
 * how many went.
 */
export function purgeJoinRequests(db: DB, now: number): number {
  let gone = db.prepare(`DELETE FROM join_requests WHERE created_at <= ?`).run(now - JOIN_REQUEST_TTL_SECONDS).changes;
  const waiting = db.prepare(`SELECT account, sarraf, seen_block AS seenBlock FROM join_requests`).all() as
    { account: string; sarraf: string; seenBlock: number }[];
  if (waiting.length) {
    const home = new Map<string, string>(); // account → its sarraf now
    const added = new Map<string, number>(); // account + sarraf → the last block that joined them
    for (const e of eventsOf(db, "memberRegistry")) {
      const sarraf = e.event === "MemberAdded" ? e.args.sarraf : e.event === "MemberRehomed" ? e.args.toSarraf : undefined;
      const account = e.args.member?.toLowerCase();
      if (sarraf) {
        home.set(account, sarraf.toLowerCase());
        added.set(`${account} ${sarraf.toLowerCase()}`, e.blockNumber);
      } else if (e.event === "MemberRemoved" || e.event === "MemberLeft") home.delete(account);
    }
    const drop = db.prepare(`DELETE FROM join_requests WHERE account = ? AND sarraf = ?`);
    for (const r of waiting)
      if (home.get(r.account) === r.sarraf || (added.get(`${r.account} ${r.sarraf}`) ?? -1) > r.seenBlock)
        gone += drop.run(r.account, r.sarraf).changes;
  }
  if (gone) logEmptied.delete(db);
  if (!logEmptied.has(db)) emptyLog(db);
  return gone;
}

const shopBody = z.object({
  mark: z.object({
    sarraf: address,
    member: address,
    shop: z.boolean(),
    issuedAt: z.union([z.string().regex(/^\d{1,12}$/), z.number().int()]),
  }),
  signature,
});

export interface MembersDeps {
  db: DB;
  chainId: number;
  /** The deployment's ProtocolGuard: verifyingContract of the members domain. */
  guard: string;
  chain: TypedDataVerifier;
  now?: () => number; // seconds
  /** MemberRegistry.sarrafOf(member) on-chain; null/throw = unknown (fails closed). */
  sarrafOf?: (member: string) => Promise<string | null>;
  /** MemberRegistry.kycLevelOf(member) on-chain: a shop needs 2. Throw = unknown (fails closed). */
  kycLevelOf?: (member: string) => Promise<number>;
  /** Web push (push.ts), fire-and-forget. */
  notify?: Notifier;
  /** Read-session holder; without one the shop mark is not readable. */
  reader?: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer?: () => Promise<string | null>;
}

/** At most one "new join request" push per desk per this many seconds. */
export const DESK_JOIN_PUSH_WINDOW_S = 600;

export function registerMembersRoutes(app: FastifyInstance, deps: MembersDeps): void {
  const { db, chainId, chain } = deps;
  const guard = deps.guard as `0x${string}`;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  initAuthSchema(db);
  const fresh = (t: bigint) => Math.abs(now() - Number(t)) <= DESK_ACCESS_TTL_SECONDS;

  const verify = (address: string, typed: Record<string, unknown>, sig: string) => verifySigned(chain, address, typed, sig);

  const salt = randomBytes(32);
  const joinsPerIp = tokenBucket({ ...JOIN_PER_IP, now, maxKeys: 10_000 });

  const hasDeposited = (sarraf: string) =>
    !!db
      .prepare(`SELECT 1 FROM events WHERE contract = 'reservePool' AND event = 'Deposited' AND lower(json_extract(args, '$.sarraf')) = ? LIMIT 1`)
      .get(sarraf.toLowerCase());

  app.post("/members/join", async (req, reply) => {
    // Anyone can make keys and sign with them: limit before the signature check, which costs an RPC call.
    const mine = joinsPerIp(ipKey(salt, req.ip));
    if (!mine.ok) return reply.code(429).header("retry-after", String(mine.retryAfter)).send({ error: "too many requests" });
    const b = joinBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const r = { ...b.data.request, issuedAt: BigInt(b.data.request.issuedAt) } as const;
    if (!fresh(r.issuedAt)) return reply.code(400).send({ error: "stale request" });
    const typed = buildJoinRequestTypedData(r as never, chainId, guard);
    if (!(await verify(r.account, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature does not match the account" });
    // Asking again replaces the account's own waiting request, so that always has room.
    const waiting = db
      .prepare(`SELECT COUNT(*) AS n, COUNT(CASE WHEN sarraf = ? THEN 1 END) AS here, COUNT(CASE WHEN account = ? AND sarraf = ? THEN 1 END) AS own FROM join_requests`)
      .get(r.sarraf.toLowerCase(), r.account.toLowerCase(), r.sarraf.toLowerCase()) as { n: number; here: number; own: number };
    if (!waiting.own && (waiting.here >= MAX_WAITING_PER_SARRAF || (waiting.n >= MAX_WAITING && !hasDeposited(r.sarraf))))
      return reply.code(503).send({ error: "the queue is full" });
    // Single-use: a captured JoinRequest cannot re-queue an entry the desk dismissed.
    if (!consumeOnce(db, typed, Number(r.issuedAt) + DESK_ACCESS_TTL_SECONDS, now()))
      return reply.code(409).send({ error: "join request already used; sign again" });
    db.prepare(
      `INSERT INTO join_requests (account, sarraf, name, issued_at, created_at, signature, consent_deadline, consent_signature, seen_block)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account, sarraf) DO UPDATE SET name=excluded.name, issued_at=excluded.issued_at, created_at=excluded.created_at, signature=excluded.signature,
         consent_deadline=excluded.consent_deadline, consent_signature=excluded.consent_signature, seen_block=excluded.seen_block`,
    ).run(
      r.account.toLowerCase(), r.sarraf.toLowerCase(), r.name, Number(r.issuedAt), now(), b.data.signature,
      b.data.consent ? Number(b.data.consent.deadline) : null, b.data.consent?.signature ?? null, Number(getLastBlock(db, 0n)),
    );
    try {
      // Anyone can sign a JoinRequest (no session), so a burst of throwaway keys
      // must not become a burst of pushes: one per desk per window.
      const sarrafLc = r.sarraf.toLowerCase();
      deps.notify?.(sarrafLc, "desk-join", undefined, {
        once: `desk-join:${sarrafLc}:${Math.floor(now() / DESK_JOIN_PUSH_WINDOW_S)}`,
      });
    } catch {
      /* best effort */
    }
    return reply.code(201).send({ ok: true });
  });

  const homeOf = async (member: string): Promise<string | null> => {
    if (!deps.sarrafOf) return null;
    try {
      return (await deps.sarrafOf(member))?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  };

  const shopChecked = async (member: string): Promise<boolean> => {
    try {
      return (await deps.kycLevelOf?.(member)) === 2;
    } catch {
      return false;
    }
  };

  /**
   * The desk marks one of ITS members as a shop (or clears the mark). Signed
   * by the sarraf; the member's on-chain sarraf must be the signer, so no desk
   * can tag another desk's customers. issuedAt must be fresh and strictly
   * newer than the stored mark, so an old signature cannot be replayed.
   */
  app.post("/members/shop", async (req, reply) => {
    const b = shopBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const m = { ...b.data.mark, issuedAt: BigInt(b.data.mark.issuedAt) };
    if (!fresh(m.issuedAt)) return reply.code(401).send({ error: "stale mark" });
    const typed = buildShopMarkTypedData(m as never, chainId, guard);
    if (!(await verify(m.sarraf, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature does not match the sarraf" });
    const sarraf = m.sarraf.toLowerCase();
    const member = m.member.toLowerCase();
    if ((await homeOf(member)) !== sarraf) return reply.code(403).send({ error: "not this sarraf's member" });
    if (m.shop && !(await shopChecked(member)))
      return reply.code(403).send({ error: "the sarraf has not checked this member's business (KYC level 2)" });
    const prev = db.prepare(`SELECT issued_at FROM shop_marks WHERE member = ?`).get(member) as
      | { issued_at: number }
      | undefined;
    if (prev && Number(m.issuedAt) <= prev.issued_at)
      return reply.code(409).send({ error: "an equal or newer mark is already stored" });
    db.prepare(
      `INSERT INTO shop_marks (member, sarraf, shop, issued_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(member) DO UPDATE SET sarraf=excluded.sarraf, shop=excluded.shop,
         issued_at=excluded.issued_at, updated_at=excluded.updated_at`,
    ).run(member, sarraf, m.shop ? 1 : 0, Number(m.issuedAt), now());
    return reply.code(201).send({ ok: true, member, sarraf, shop: m.shop });
  });

  /** For the member, its sarraf and the maintainer. A mark counts only while
   *  the member still banks with the marking sarraf, at KYC level 2. */
  app.get("/members/:addr/shop", async (req, reply) => {
    const p = address.safeParse((req.params as { addr: string }).addr);
    if (!p.success) return reply.code(400).send({ error: "bad address" });
    const member = p.data.toLowerCase();
    const who = deps.reader?.(req) ?? null;
    if (!who) return reply.code(401).send({ error: "sign in first" });
    const m = await deps.maintainer?.().catch(() => null);
    if (who !== member && who !== (await homeOf(member)) && who !== m?.toLowerCase())
      return reply.code(403).send({ error: "not yours to read" });
    const row = db.prepare(`SELECT sarraf, shop FROM shop_marks WHERE member = ?`).get(member) as
      | { sarraf: string; shop: number }
      | undefined;
    if (!row) return { member, shop: false, sarraf: null };
    const home = await homeOf(member);
    return { member, shop: row.shop === 1 && home === row.sarraf && (await shopChecked(member)), sarraf: row.sarraf };
  });

  /** Read (and optionally dismiss one entry of) the caller's own queue. */
  app.post("/members/queue", async (req, reply) => {
    const b = accessBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const a = { ...b.data.access, issuedAt: BigInt(b.data.access.issuedAt) };
    if (!fresh(a.issuedAt)) return reply.code(401).send({ error: "desk access expired" });
    const typed = buildDeskAccessTypedData(a as never, chainId, guard);
    if (!(await verify(a.sarraf, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature does not match the sarraf" });
    const sarraf = a.sarraf.toLowerCase();
    // A dismiss mutates the queue: its DeskAccess signature is single-use, so
    // a captured one cannot be replayed to wipe entries. (Reads may reuse one
    // within its 10-minute freshness window, which the desk relies on.)
    if (b.data.dismiss && !consumeOnce(db, typed, Number(a.issuedAt) + DESK_ACCESS_TTL_SECONDS, now()))
      return reply.code(409).send({ error: "desk access already used for a change; sign again" });
    let gone = 0;
    if (b.data.dismiss)
      gone += db.prepare(`DELETE FROM join_requests WHERE account = ? AND sarraf = ?`).run(b.data.dismiss.toLowerCase(), sarraf).changes;
    gone += db.prepare(`DELETE FROM join_requests WHERE created_at <= ?`).run(now() - JOIN_REQUEST_TTL_SECONDS).changes;
    if (gone) logEmptied.delete(db); // the next purge empties it
    const rows = db
      .prepare(`SELECT account, name, issued_at AS issuedAt, signature, consent_deadline AS consentDeadline, consent_signature AS consentSignature, created_at AS createdAt FROM join_requests WHERE sarraf = ? ORDER BY created_at`)
      .all(sarraf) as { account: string; consentDeadline: number | null; consentSignature: string | null }[];
    return {
      requests: rows.map(({ consentDeadline, consentSignature, ...r }) =>
        consentSignature ? { ...r, consent: { deadline: consentDeadline, signature: consentSignature } } : r),
    };
  });
}
