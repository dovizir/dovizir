/**
 * What a sarraf tells about its business, for the check that certification
 * needs (sdk/business.ts).
 *
 *   POST /business-details           set or delete, signed by the sarraf itself
 *   POST /business-details/request   what has to change ("" takes it back), signed by whoever decides:
 *                                    the business approver, or the maintainer while nobody is named
 *   POST /business-details/seen      read session of whoever decides: this version is on the screen that an
 *                                    approval is about to be signed from
 *   GET  /business-details/:sarraf   read session of that sarraf, the maintainer or the approver;
 *                                    the evidence collector's token while a check of it is open
 *
 * Private: no other route reads these tables, nothing of it is logged or
 * pushed, and no error repeats what was sent. At rest it is encrypted
 * (toman-crypto.ts); without TOMAN_DATA_KEY nothing is taken or given.
 *
 * Every version is kept with its time, so whoever decides sees what changed
 * after an approval, and `businessChanges` says which ones still need an
 * answer: each opens its own check (maintainer-decisions.ts). The chain does
 * not say which version an approval was about, so the app records the one the
 * approver had on the screen; an approval answers that one only. Deleting wipes
 * the contents of every version. The times stay, and with them the last
 * issuedAt: an old signature cannot bring anything back.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  buildBusinessChangeRequestTypedData,
  buildBusinessDetailsTypedData,
  BUSINESS_DECISION_KINDS,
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
import { checkable, type BusinessChange } from "./maintainer-decisions.js";
import type { MaintainerRouteDeps } from "./maintainer-routes.js";
import { listDecisions } from "./maintainer-store.js";
import { tokenBucket } from "./rate-limit.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import type { IndexedEvent } from "./types.js";

/** New versions per sarraf in 24 hours. A deletion is always possible. */
export const CHANGES_PER_DAY = 10;
/** Anyone with a key can sign for its own account. Past this many, only those whose business can come up for a check. */
export const MAX_ACCOUNTS = 10_000;
/** Signed requests per client IP (each costs a signature check on the chain). */
export const POST_RATE = { burst: 20, perSecond: 1 / 30 };

export function initBusinessSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS business_details (
      sarraf    TEXT NOT NULL,
      version   INTEGER NOT NULL,            -- 1, 2, 3… per sarraf
      slug      TEXT NOT NULL,               -- its short name: hashing everybody's on each read would stall the server
      deleted   INTEGER NOT NULL DEFAULT 0,  -- this version is a deletion
      sealed    TEXT,                        -- NULL once deleted
      issued_at INTEGER NOT NULL,
      at        INTEGER NOT NULL,            -- chain clock, to compare with approvals
      PRIMARY KEY (sarraf, version)
    );
    CREATE INDEX IF NOT EXISTS business_details_slug ON business_details(slug);
    CREATE TABLE IF NOT EXISTS business_requests (
      sarraf    TEXT PRIMARY KEY,
      version   INTEGER NOT NULL,            -- of the details it is about
      sealed    TEXT,                        -- NULL: taken back, or the details were deleted
      issued_at INTEGER NOT NULL,
      at        INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS business_seen (
      sarraf    TEXT PRIMARY KEY,
      version   INTEGER NOT NULL,            -- the last one that whoever decides had on the screen when signing
      reviewer  TEXT NOT NULL,
      at        INTEGER NOT NULL             -- chain clock, the first time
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

/**
 * The last word that answers the details as they stand. An approval does only if
 * their newest version was recorded as seen before it; without a record it was
 * not seen. A withdrawal always does: it lets nothing through.
 */
function answer(db: DB, events: IndexedEvent[], sarraf: string, last: Row | undefined): ReturnType<typeof lastVerdict> {
  const v = lastVerdict(events, sarraf);
  if (!v?.approved || !last) return v;
  const seen = db.prepare(`SELECT version, at FROM business_seen WHERE sarraf = ?`).get(sarraf) as { version: number; at: number } | undefined;
  return seen && seen.version === last.version && seen.at <= v.at ? v : undefined;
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
 * For the rules that open decisions: what was given, changed or deleted and not
 * answered since by an approval of that very version or a withdrawal. Each version has its own `ref`,
 * so a new check starts without the evidence found for the one before.
 */
export function businessChanges(db: DB, events: IndexedEvent[]): BusinessChange[] {
  return [...checkable(events)].flatMap((sarraf) => {
    const last = lastRow(db, sarraf);
    if (!last || last.at < (answer(db, events, sarraf, last)?.at ?? 0)) return [];
    return [{ sarraf, ref: `details-${last.version}`, changedAt: last.at, deleted: last.deleted === 1 }];
  });
}

export interface BusinessDeps {
  db: DB;
  chainId: number;
  /** The deployment's ProtocolGuard: verifyingContract of the signed domain. */
  guard: string;
  chain: TypedDataVerifier;
  /** Read-session holder, or null. */
  reader: MaintainerRouteDeps["reader"];
  /** The maintainer and the business approver, as the chain names them now. */
  roles: MaintainerRouteDeps["roles"];
  collector?: MaintainerRouteDeps["collector"];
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

const seenBody = z.object({ sarraf: address, version: z.number().int().min(1).max(1e9) }).strict();

export function registerBusinessDetails(app: FastifyInstance, deps: BusinessDeps): void {
  const { db, key, chainId } = deps;
  const guard = deps.guard as `0x${string}`;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const spend = tokenBucket({ ...POST_RATE, now });
  initBusinessSchema(db);

  const same = (a: string, b: string | null | undefined) => a.toLowerCase() === b?.toLowerCase();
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
    const twin = db.prepare(`SELECT 1 FROM business_details WHERE slug = ? AND sarraf <> ? LIMIT 1`).get(slug, sarraf);
    return twin || knownSarrafs(events).some((s) => s !== sarraf && sarrafSlug(s) === slug) ? sarraf : slug;
  };

  const view = (sarraf: string, decider = false, events = allEvents(db)): BusinessDetailsReply => {
    const last = lastRow(db, sarraf);
    const details = detailsOf(sarraf, last);
    const { state, request } = businessState(last && { at: last.at, given: !!details }, askedOf(sarraf, last?.version), answer(db, events, sarraf, last));
    const history = decider
      ? (db.prepare(`SELECT * FROM business_details WHERE sarraf = ? ORDER BY version`).all(sarraf) as Row[])
          .map((r) => ({ version: r.version, at: r.at, deleted: r.deleted === 1, details: detailsOf(sarraf, r) }))
      : undefined;
    return {
      details,
      version: last?.version ?? 0,
      changedAt: last?.at ?? null,
      state: state === "checking" && !checkable(events).has(sarraf) ? "waiting" : state,
      request,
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
  /** Null: not known now. */
  const whoDecides = async () => {
    const { maintainer, approver } = await deps.roles();
    return approver === undefined ? null : approver ?? maintainer;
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
        db.prepare(`INSERT INTO business_details (sarraf, version, slug, deleted, issued_at, at) VALUES (?, ?, ?, 1, ?, ?)`).run(sarraf, version, sarrafSlug(sarraf), issuedAt, t);
      })();
      return view(sarraf, false, events);
    }
    // Sent again unchanged: no new check, unless it answers a request ("it is fixed, look again").
    const before = view(sarraf, false, events);
    if (before.details && !differs(before.details).length && before.state !== "change") return before;
    const today = db.prepare(`SELECT COUNT(*) AS n FROM business_details WHERE sarraf = ? AND deleted = 0 AND at > ?`).get(sarraf, t - 86_400) as { n: number };
    if (today.n >= CHANGES_PER_DAY) return reply.code(429).send({ error: "changed too often today" });
    const accounts = db.prepare(`SELECT COUNT(DISTINCT sarraf) AS n FROM business_details`).get() as { n: number };
    if (!last && accounts.n >= MAX_ACCOUNTS && !checkable(events).has(sarraf)) return reply.code(503).send({ error: "not available" });
    db.prepare(`INSERT INTO business_details (sarraf, version, slug, sealed, issued_at, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(sarraf, version, sarrafSlug(sarraf), seal(key, JSON.stringify(given), `business|${sarraf}|${version}`), issuedAt, t);
    return reply.code(201).send(view(sarraf, false, events));
  });

  app.post("/business-details/request", route, async (req, reply) => {
    const b = requestBody.safeParse(req.body);
    if (!admit(req.ip, reply, b.data?.request.issuedAt)) return reply;
    const r = b.data!.request;
    const sarraf = r.sarraf.toLowerCase();
    if (plainLine(r.text) !== r.text || r.text.length > BUSINESS_MAX.request) return reply.code(400).send({ error: "bad request" });
    const decider = await whoDecides();
    if (!decider) return reply.code(503).send({ error: "roles unknown" });
    if (!same(r.reviewer, decider)) return reply.code(403).send({ error: "not the one who decides" });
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

  app.post("/business-details/seen", route, async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const who = deps.reader(req)?.toLowerCase();
    if (!who) return reply.code(401).send({ error: "sign in first" });
    const decider = await whoDecides();
    if (!decider) return reply.code(503).send({ error: "roles unknown" });
    if (!same(who, decider)) return reply.code(403).send({ error: "not the one who decides" });
    const b = seenBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const sarraf = b.data.sarraf.toLowerCase();
    const { version } = b.data;
    if (lastRow(db, sarraf)?.version !== version) return reply.code(409).send({ error: "the details have changed" });
    // The first time stays: looking again later does not undo an approval given since.
    db.prepare(
      `INSERT INTO business_seen (sarraf, version, reviewer, at) VALUES (?, ?, ?, ?)
       ON CONFLICT(sarraf) DO UPDATE SET version = excluded.version, reviewer = excluded.reviewer, at = excluded.at WHERE version <> excluded.version`,
    ).run(sarraf, version, who, chainNow(allEvents(db), now()));
    return view(sarraf, true);
  });

  app.get("/business-details/:sarraf", route, async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const p = address.safeParse((req.params as { sarraf: string }).sarraf);
    if (!p.success) return reply.code(400).send({ error: "bad address" });
    const sarraf = p.data.toLowerCase();
    if (deps.collector?.(req)) {
      if (!listDecisions(db, "open", BUSINESS_DECISION_KINDS).some((d) => same(sarraf, d.subject))) return reply.code(404).send({ error: "no open check" });
      if (!key) return reply.code(503).send({ error: "not available" });
      const { details, mark } = view(sarraf);
      return { details, mark } satisfies BusinessForCollector;
    }
    const who = deps.reader(req);
    if (!who) return reply.code(401).send({ error: "sign in first" });
    const own = same(who, sarraf);
    if (!own) {
      const { maintainer, approver } = await deps.roles();
      if (!same(who, maintainer) && !same(who, approver))
        return maintainer && approver !== undefined
          ? reply.code(403).send({ error: "not yours to read" })
          : reply.code(503).send({ error: "roles unknown" });
    }
    if (!key) return reply.code(503).send({ error: "not available" });
    return view(sarraf, !own);
  });
}
