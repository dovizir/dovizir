/**
 * What a sarraf tells about its business, for the check that certification
 * needs (sdk/business.ts).
 *
 *   POST /business-details           set or delete, signed by the sarraf itself
 *   POST /business-details/request   what has to change, signed by the maintainer ("" takes it back)
 *   GET  /business-details/:sarraf   read session of that sarraf or the maintainer,
 *                                    or the evidence collector's token
 *
 * Private: no other route reads these tables, nothing of it is logged or
 * pushed, and no error repeats what was sent. At rest it is encrypted
 * (toman-crypto.ts); without TOMAN_DATA_KEY nothing is taken or given.
 *
 * Every version is kept with its time, so the maintainer sees what changed
 * after an approval, and `businessRechecks` says whose business must be checked
 * again for it. Deleting wipes the contents of every version. The times stay,
 * and with them the last issuedAt: an old signature cannot bring anything back.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  buildBusinessChangeRequestTypedData,
  buildBusinessDetailsTypedData,
  BUSINESS_MAX,
  BUSINESS_TTL_SECONDS,
  NO_BUSINESS_DETAILS,
  normalizeBusinessDetails,
  plainLine,
  sarrafSlug,
  type BusinessDetails,
  type BusinessDetailsReply,
  type BusinessField,
  type BusinessForCollector,
  type BusinessState,
  type TypedDataVerifier,
} from "@dovizir/sdk";
import { allEvents, type DB } from "./db.js";
import { verifySigned } from "./auth.js";
import { approvalOf, chainNow, knownSarrafs } from "./derive.js";
import { tokenBucket } from "./rate-limit.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import type { IndexedEvent } from "./types.js";

/** New versions per sarraf in 24 hours. A deletion is always possible. */
export const CHANGES_PER_DAY = 10;
/** Anyone with a key can sign for its own account. Past this many, only accounts that have put USDT in the pool. */
export const MAX_ACCOUNTS = 10_000;
/** Signed requests per client IP (each costs a signature check on the chain). */
export const POST_RATE = { burst: 20, perSecond: 1 / 30 };

export function initBusinessSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS business_details (
      sarraf    TEXT NOT NULL,
      version   INTEGER NOT NULL,            -- 1, 2, 3… per sarraf
      deleted   INTEGER NOT NULL DEFAULT 0,  -- this version is a deletion
      sealed    TEXT,                        -- NULL once deleted
      issued_at INTEGER NOT NULL,
      at        INTEGER NOT NULL,            -- chain clock, to compare with approvals
      PRIMARY KEY (sarraf, version)
    );
    CREATE TABLE IF NOT EXISTS business_requests (
      sarraf    TEXT PRIMARY KEY,
      version   INTEGER NOT NULL,            -- of the details it is about
      sealed    TEXT,                        -- NULL: taken back, or the details were deleted
      issued_at INTEGER NOT NULL,
      at        INTEGER NOT NULL
    );
  `);
}

interface Row { version: number; deleted: number; sealed: string | null; issued_at: number; at: number }

const lastRow = (db: DB, sarraf: string) =>
  db.prepare(`SELECT * FROM business_details WHERE sarraf = ? ORDER BY version DESC LIMIT 1`).get(sarraf) as Row | undefined;

/** The last word of the business approver about this sarraf, on the chain. */
function lastVerdict(events: IndexedEvent[], sarraf: string): { approved: boolean; at: number; reason: string | null } | undefined {
  let v: { approved: boolean; at: number; reason: string | null } | undefined;
  for (const e of events) {
    if (e.contract !== "sarrafRegistry" || (e.args.sarraf ?? "").toLowerCase() !== sarraf) continue;
    if (e.event === "BusinessApproved") v = { approved: true, at: e.blockTime, reason: null };
    else if (e.event === "BusinessApprovalWithdrawn") v = { approved: false, at: e.blockTime, reason: e.args.reason ?? null };
  }
  return v;
}

/** Whatever happened last counts. In the same second, the sarraf's change: it is checked once more rather than not at all. */
export function businessState(
  change: { at: number; given: boolean } | undefined,
  asked: { at: number; text: string } | undefined,
  verdict: { approved: boolean; at: number; reason: string | null } | undefined,
): { state: BusinessState; request: string | null } {
  let last: { at: number; state: BusinessState; request: string | null } = change
    ? { at: change.at, state: change.given ? "checking" : "none", request: null }
    : { at: -1, state: "none", request: null };
  if (verdict && verdict.at > last.at)
    last = { at: verdict.at, state: verdict.approved ? "approved" : "change", request: verdict.reason };
  if (asked && asked.at >= last.at) last = { at: asked.at, state: "change", request: asked.text };
  return { state: last.state, request: last.request };
}

/**
 * For the rules that open decisions: an approval is in force, but the details
 * changed or were deleted after the approver last spoke. Each change has its
 * own `ref`, so a new check starts without the old one's evidence. Gone from
 * the list once the approver has approved or withdrawn again.
 */
export function businessRechecks(db: DB, events: IndexedEvent[], now: number): { sarraf: string; ref: string; approvedAt: number; changedAt: number; deleted: boolean }[] {
  const t = chainNow(events, now);
  const ever = new Set(events.filter((e) => e.contract === "sarrafRegistry" && e.event === "BusinessApproved").map((e) => e.args.sarraf!.toLowerCase()));
  return [...ever].flatMap((sarraf) => {
    const approval = approvalOf(events, sarraf, t);
    const last = lastRow(db, sarraf);
    if (!approval || !last || last.at < lastVerdict(events, sarraf)!.at) return [];
    return [{ sarraf, ref: `details-${last.version}`, approvedAt: approval.approvedAt, changedAt: last.at, deleted: last.deleted === 1 }];
  });
}

type Req = { headers: Record<string, unknown> };

/** Does this request carry the evidence collector's token? It is in the file COLLECTOR_TOKEN_FILE; without one nobody is the collector. */
export function collectorToken(env: Record<string, string | undefined>): (req: Req) => boolean {
  if (!env.COLLECTOR_TOKEN_FILE) return () => false;
  let token = "";
  try {
    token = readFileSync(env.COLLECTOR_TOKEN_FILE, "utf8").trim();
  } catch {
    /* said below */
  }
  if (!/^[\x21-\x7e]{32,512}$/.test(token)) {
    console.warn("[indexer] COLLECTOR_TOKEN_FILE holds no token of 32 characters or more: the evidence collector is off");
    return () => false;
  }
  const hash = (s: string) => createHash("sha256").update(s).digest();
  const want = hash(token);
  return (req) => {
    const h = req.headers.authorization;
    return typeof h === "string" && h.startsWith("Bearer ") && timingSafeEqual(hash(h.slice(7)), want);
  };
}

export interface BusinessDeps {
  db: DB;
  chainId: number;
  /** The deployment's ProtocolGuard: verifyingContract of the signed domain. */
  guard: string;
  chain: TypedDataVerifier;
  /** Read-session holder, or null. */
  reader: (req: Req) => string | null;
  /** Who may read everybody's details and ask for a change; null or a throw = nobody. */
  maintainer: () => Promise<string | null>;
  collector: (req: Req) => boolean;
  key: DataKey | null;
  now?: () => number; // seconds
}

const FIELDS = Object.keys(NO_BUSINESS_DETAILS) as BusinessField[];
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const signature = z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/);
const text = z.string().max(400);
const time = z.number().int().min(0).max(1e12);
const updateBody = z.object({
  update: z.object({
    sarraf: address, action: z.enum(["set", "delete"]), issuedAt: time,
    name: text, address: text, phone: text, since: z.number().int().min(0).max(9999), website: text, telegram: text, instagram: text,
  }),
  signature,
});
const requestBody = z.object({
  request: z.object({ reviewer: address, sarraf: address, version: z.number().int().min(1).max(1e9), text, issuedAt: time }),
  signature,
});

export function registerBusinessDetails(app: FastifyInstance, deps: BusinessDeps): void {
  const { db, key, chainId } = deps;
  const guard = deps.guard as `0x${string}`;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const spend = tokenBucket({ ...POST_RATE, now });
  initBusinessSchema(db);

  const isMaintainer = async (who: string) => {
    try {
      return (await deps.maintainer())?.toLowerCase() === who.toLowerCase();
    } catch {
      return false;
    }
  };
  const fresh = (issuedAt: number) => Math.abs(now() - issuedAt) <= BUSINESS_TTL_SECONDS;

  const detailsOf = (sarraf: string, r: Row | undefined): BusinessDetails | null => {
    const s = r?.sealed ? open(key, r.sealed, `business|${sarraf}|${r.version}`) : null;
    return s === null ? null : (JSON.parse(s) as BusinessDetails);
  };
  const askedOf = (sarraf: string, version: number | undefined) => {
    const r = db.prepare(`SELECT * FROM business_requests WHERE sarraf = ? AND version = ? AND sealed IS NOT NULL`).get(sarraf, version ?? 0) as Row | undefined;
    const s = r && open(key, r.sealed!, `business-request|${sarraf}|${r.version}`);
    return s ? { at: r.at, text: s } : undefined;
  };
  /** The short name every sarraf has in links; its whole address if somebody else's is the same (they can be searched for). */
  const markOf = (sarraf: string, events: IndexedEvent[]) => {
    const slug = sarrafSlug(sarraf);
    const given = (db.prepare(`SELECT DISTINCT sarraf FROM business_details`).all() as { sarraf: string }[]).map((r) => r.sarraf);
    return [...knownSarrafs(events), ...given].some((s) => s !== sarraf && sarrafSlug(s) === slug) ? sarraf : slug;
  };

  const view = (sarraf: string, maintainer = false, events = allEvents(db)): BusinessDetailsReply => {
    const last = lastRow(db, sarraf);
    const details = detailsOf(sarraf, last);
    const history = maintainer
      ? (db.prepare(`SELECT * FROM business_details WHERE sarraf = ? ORDER BY version`).all(sarraf) as Row[])
          .map((r) => ({ version: r.version, at: r.at, deleted: r.deleted === 1, details: detailsOf(sarraf, r) }))
      : undefined;
    return {
      details,
      version: last?.version ?? 0,
      changedAt: last?.at ?? null,
      ...businessState(last && { at: last.at, given: !!details }, askedOf(sarraf, last?.version), lastVerdict(events, sarraf)),
      approvedAt: approvalOf(events, sarraf, chainNow(events, now()))?.approvedAt ?? null,
      mark: markOf(sarraf, events),
      ...(history ? { history } : {}),
    };
  };

  // Fastify's own errors can quote the body (a JSON syntax error does): replaced by fixed words.
  const route = {
    bodyLimit: 16 * 1024,
    errorHandler: (e: { statusCode?: number; name: string; code?: string }, _req: unknown, reply: FastifyReply) => {
      const code = e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500;
      if (code === 500) console.error(`[business] ${e.name} ${e.code ?? ""}`);
      void reply.code(code).send({ error: code === 500 ? "internal error" : "bad request" });
    },
  };
  /** What every signed request needs first; a reply was sent if this is false. */
  const admit = (ip: string, reply: FastifyReply, issuedAt: number | undefined): boolean => {
    void reply.header("cache-control", "no-store");
    const s = spend(ip);
    if (!s.ok) void reply.code(429).header("retry-after", String(s.retryAfter)).send({ error: "too many requests" });
    else if (issuedAt === undefined) void reply.code(400).send({ error: "bad request" });
    else if (!key) void reply.code(503).send({ error: "not available" });
    else if (!fresh(issuedAt)) void reply.code(401).send({ error: "stale signature" });
    else return true;
    return false;
  };

  app.post("/business-details", route, async (req, reply) => {
    const b = updateBody.safeParse(req.body);
    if (!admit(req.ip, reply, b.data?.update.issuedAt)) return reply;
    const { sarraf: signer, action, issuedAt, ...given } = b.data!.update;
    const sarraf = signer.toLowerCase();
    const differs = (x: BusinessDetails) => FIELDS.filter((k) => x[k] !== given[k]);
    if (action === "set") {
      // Stored exactly as signed, so only the one spelling is taken.
      const { details, bad } = normalizeBusinessDetails(given, new Date(now() * 1000).getUTCFullYear());
      const fields = bad.length ? bad : differs(details);
      if (fields.length) return reply.code(400).send({ error: "bad details", fields });
    } else if (differs(NO_BUSINESS_DETAILS).length) return reply.code(400).send({ error: "bad request" });
    const typed = buildBusinessDetailsTypedData({ ...given, sarraf: signer as `0x${string}`, action, issuedAt: BigInt(issuedAt) }, chainId, guard);
    if (!(await verifySigned(deps.chain, signer, typed, b.data!.signature)))
      return reply.code(401).send({ error: "signature does not match the sarraf" });

    // Nothing below waits, so two racing requests cannot both pass.
    const last = lastRow(db, sarraf);
    if (last && issuedAt <= last.issued_at) return reply.code(409).send({ error: "an equal or newer change is already stored" });
    const events = allEvents(db);
    const t = chainNow(events, now());
    const version = (last?.version ?? 0) + 1;
    if (action === "delete") {
      if (!last || last.deleted) return reply.code(409).send({ error: "nothing to delete" });
      db.transaction(() => {
        db.prepare(`UPDATE business_details SET sealed = NULL WHERE sarraf = ?`).run(sarraf);
        db.prepare(`UPDATE business_requests SET sealed = NULL WHERE sarraf = ?`).run(sarraf);
        db.prepare(`INSERT INTO business_details (sarraf, version, deleted, issued_at, at) VALUES (?, ?, 1, ?, ?)`).run(sarraf, version, issuedAt, t);
      })();
      return view(sarraf, false, events);
    }
    // Sent again unchanged: no new check, unless it answers a request ("it is fixed, look again").
    const before = view(sarraf, false, events);
    if (before.details && !differs(before.details).length && before.state !== "change") return before;
    const today = db.prepare(`SELECT COUNT(*) AS n FROM business_details WHERE sarraf = ? AND deleted = 0 AND at > ?`).get(sarraf, t - 86_400) as { n: number };
    if (today.n >= CHANGES_PER_DAY) return reply.code(429).send({ error: "changed too often today" });
    const accounts = db.prepare(`SELECT COUNT(DISTINCT sarraf) AS n FROM business_details`).get() as { n: number };
    if (!last && accounts.n >= MAX_ACCOUNTS && !knownSarrafs(events).includes(sarraf)) return reply.code(503).send({ error: "not available" });
    db.prepare(`INSERT INTO business_details (sarraf, version, sealed, issued_at, at) VALUES (?, ?, ?, ?, ?)`)
      .run(sarraf, version, seal(key, JSON.stringify(given), `business|${sarraf}|${version}`), issuedAt, t);
    return reply.code(201).send(view(sarraf, false, events));
  });

  app.post("/business-details/request", route, async (req, reply) => {
    const b = requestBody.safeParse(req.body);
    if (!admit(req.ip, reply, b.data?.request.issuedAt)) return reply;
    const r = b.data!.request;
    const sarraf = r.sarraf.toLowerCase();
    if (plainLine(r.text) !== r.text || r.text.length > BUSINESS_MAX.request) return reply.code(400).send({ error: "bad request" });
    if (!(await isMaintainer(r.reviewer))) return reply.code(403).send({ error: "not the maintainer" });
    const typed = buildBusinessChangeRequestTypedData(
      { ...r, reviewer: r.reviewer as `0x${string}`, sarraf: r.sarraf as `0x${string}`, issuedAt: BigInt(r.issuedAt) }, chainId, guard);
    if (!(await verifySigned(deps.chain, r.reviewer, typed, b.data!.signature)))
      return reply.code(401).send({ error: "signature does not match" });

    const last = lastRow(db, sarraf);
    if (!last || last.deleted || last.version !== r.version) return reply.code(409).send({ error: "the details have changed" });
    const before = db.prepare(`SELECT issued_at FROM business_requests WHERE sarraf = ?`).get(sarraf) as { issued_at: number } | undefined;
    if (before && r.issuedAt <= before.issued_at) return reply.code(409).send({ error: "an equal or newer request is already stored" });
    db.prepare(
      `INSERT INTO business_requests (sarraf, version, sealed, issued_at, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sarraf) DO UPDATE SET version = excluded.version, sealed = excluded.sealed, issued_at = excluded.issued_at, at = excluded.at`,
    ).run(sarraf, r.version, r.text ? seal(key, r.text, `business-request|${sarraf}|${r.version}`) : null, r.issuedAt, chainNow(allEvents(db), now()));
    return reply.code(201).send(view(sarraf, true));
  });

  app.get("/business-details/:sarraf", route, async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const p = address.safeParse((req.params as { sarraf: string }).sarraf);
    if (!p.success) return reply.code(400).send({ error: "bad address" });
    const sarraf = p.data.toLowerCase();
    const collector = deps.collector(req);
    const who = collector ? null : deps.reader(req);
    if (!collector && !who) return reply.code(401).send({ error: "sign in first" });
    const maintainer = !!who && (await isMaintainer(who));
    if (who && who !== sarraf && !maintainer) return reply.code(403).send({ error: "not yours to read" });
    if (!key) return reply.code(503).send({ error: "not available" });
    const v = view(sarraf, maintainer);
    if (!collector) return v;
    const { details, changedAt, mark } = v;
    return { details, changedAt, mark } satisfies BusinessForCollector;
  });
}
