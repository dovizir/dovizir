/**
 * "My sarraf does not use Dovizir": the public form at /ask. A visitor names a
 * city and a sarraf, and the maintainer contacts that sarraf.
 *
 *   POST   /sarraf-requests                      public, rate and size limited
 *   GET    /admin/sarraf-requests                maintainer read session
 *   POST   /admin/sarraf-requests/:id/contacted  maintainer read session
 *   DELETE /admin/sarraf-requests/:id            maintainer read session
 *
 * Everything typed is personal data, so:
 *   - it is stored only encrypted (AES-256-GCM, SARRAF_REQUEST_KEY; each row
 *     bound to its id). No key: submissions are refused, never stored in plain;
 *   - it is deleted 90 days after it was sent (at start, hourly, and before
 *     every read). The file is separate from the indexer database because the
 *     daily backup copies that one, and a backup would outlive the deletion;
 *   - nothing of it is logged or echoed, and the sender's IP address is never
 *     stored: the rate limit keeps a keyed hash in memory, under a key that
 *     dies with the process.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { isIPv6 } from "node:net";
import Database from "better-sqlite3";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DB } from "./db.js";
import { tokenBucket } from "./rate-limit.js";
import { open, seal, type DataKey } from "./toman-crypto.js";

export const RETENTION_SECONDS = 90 * 86_400;
const PURGE_EVERY_MS = 3_600_000;
/** Stops a flood from filling the disk; far above any real list. */
export const MAX_ROWS = 20_000;
/** Many visitors share one carrier or VPN address, so this is not tight. */
const PER_IP = { burst: 10, perSecond: 10 / 3600 };
const GLOBAL = { burst: 500, perSecond: 500 / 86_400 };

// Removed, not refused: a phone number copied from a contact list often arrives
// wrapped in invisible direction marks. The zero-width non-joiner stays, because
// Persian spelling needs it.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const clean = (s: string) => s.replace(/\s+/g, " ").replace(INVISIBLE, "").trim();
const text = (max: number) => z.string().transform(clean).pipe(z.string().max(max));
const required = (max: number) => text(max).refine((s) => /[\p{L}\p{N}]/u.test(s));

const requestBody = z
  .object({
    city: required(80),
    sarrafName: required(100),
    sarrafContact: text(200).optional(),
    visitorContact: text(200).optional(),
    /** Yes only if the visitor ticked the box: we may tell the sarraf who asked. */
    mayTellSarraf: z.boolean().optional(),
    /** The spam trap: a field people cannot see. Filled in = not a person. */
    topic: z.string().optional(),
  })
  .strict();

interface Details {
  city: string;
  sarrafName: string;
  sarrafContact: string | null;
  visitorContact: string | null;
  mayTellSarraf: boolean;
}

/** `details` is null when the row does not open with the current key. */
export interface SarrafRequest {
  id: string;
  createdAt: number;
  contactedAt: number | null;
  details: Details | null;
}

export interface SarrafRequestDeps {
  db: DB;
  /** SARRAF_REQUEST_KEY; null = submissions are refused. */
  key: DataKey | null;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer: () => Promise<string | null>;
  now?: () => number;
  maxRows?: number;
}

/** The form's own database file: owner-only, and freed pages are overwritten. */
export function openSarrafRequestsDb(path: string): DB {
  const db = new Database(path);
  if (path !== ":memory:") chmodSync(path, 0o600);
  db.pragma("secure_delete = ON");
  return db;
}

/** One IPv6 customer holds a whole /64, so that is what counts as one sender. */
function network(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(gap).fill("0"), ...right].slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}

/** Rate-limit key for an address: not reversible without the in-memory salt. */
export function ipKey(salt: Buffer, ip: string): string {
  return createHmac("sha256", salt).update(network(ip)).digest("base64");
}

const aad = (id: string) => `sarraf-request|${id}`;

export function mountSarrafRequests(app: FastifyInstance, deps: SarrafRequestDeps): { purge: () => number } {
  const { db, key } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const maxRows = deps.maxRows ?? MAX_ROWS;
  db.exec(`CREATE TABLE IF NOT EXISTS sarraf_requests (
    id           TEXT PRIMARY KEY,
    created_at   INTEGER NOT NULL,
    contacted_at INTEGER,
    details      TEXT NOT NULL
  )`);

  const purge = () => db.prepare("DELETE FROM sarraf_requests WHERE created_at <= ?").run(now() - RETENTION_SECONDS).changes;
  purge();
  const timer = setInterval(() => {
    try {
      purge();
    } catch (e) {
      console.error(`[sarraf-requests] deletion failed: ${(e as Error).name}`);
    }
  }, PURGE_EVERY_MS);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));

  const salt = randomBytes(32);
  const perIp = tokenBucket({ ...PER_IP, now, maxKeys: 10_000 });
  // One shared bucket against address spraying.
  const global = tokenBucket({ ...GLOBAL, now });
  const tooMany = (reply: FastifyReply, retryAfter: number) =>
    reply.code(429).header("retry-after", String(retryAfter)).send({ error: "too many requests" });

  app.post("/sarraf-requests", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    if (!key) return reply.code(503).send({ error: "the form is not available" });
    const mine = perIp(ipKey(salt, req.ip));
    if (!mine.ok) return tooMany(reply, mine.retryAfter);
    const b = requestBody.safeParse(req.body);
    // The field name only: never echo what was typed.
    if (!b.success) return reply.code(400).send({ error: `invalid ${b.error.issues[0]?.path[0] ?? "request"}` });
    // The same answer as a real one, so a bot learns nothing.
    if (b.data.topic) return reply.code(201).send({ ok: true });
    const all = global("all");
    if (!all.ok) return tooMany(reply, all.retryAfter);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM sarraf_requests").get() as { n: number };
    if (n >= maxRows) return reply.code(503).send({ error: "the form is not available" });
    const id = randomBytes(12).toString("hex");
    const details: Details = {
      city: b.data.city,
      sarrafName: b.data.sarrafName,
      sarrafContact: b.data.sarrafContact || null,
      visitorContact: b.data.visitorContact || null,
      // Without a contact there is nobody to name, so the answer stays "no".
      mayTellSarraf: !!b.data.visitorContact && b.data.mayTellSarraf === true,
    };
    db.prepare("INSERT INTO sarraf_requests (id, created_at, details) VALUES (?, ?, ?)").run(
      id,
      now(),
      seal(key, JSON.stringify(details), aad(id)),
    );
    return reply.code(201).send({ ok: true });
  });

  /** True only for the maintainer; otherwise the reply is already sent. */
  async function maintainerOnly(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    reply.header("cache-control", "no-store");
    const who = deps.reader(req);
    if (!who) {
      reply.code(401).send({ error: "sign in to read: POST /session/challenge, then /session" });
      return false;
    }
    const m = await deps.maintainer().catch(() => null);
    if (!m) {
      reply.code(503).send({ error: "maintainer unknown (chain unreachable)" });
      return false;
    }
    if (m.toLowerCase() !== who.toLowerCase()) {
      reply.code(403).send({ error: "maintainer only" });
      return false;
    }
    return true;
  }

  const read = (id: string, blob: string): Details | null => {
    const plain = key ? open(key, blob, aad(id)) : null;
    if (plain === null) return null;
    const d = JSON.parse(plain) as Details;
    // Anything but an explicit yes, a missing field included, is a no.
    return { ...d, mayTellSarraf: d.mayTellSarraf === true };
  };

  app.get("/admin/sarraf-requests", async (req, reply) => {
    if (!(await maintainerOnly(req, reply))) return reply;
    purge();
    const rows = db
      .prepare("SELECT id, created_at, contacted_at, details FROM sarraf_requests ORDER BY created_at DESC, rowid DESC")
      .all() as { id: string; created_at: number; contacted_at: number | null; details: string }[];
    const requests: SarrafRequest[] = rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      contactedAt: r.contacted_at,
      details: read(r.id, r.details),
    }));
    return { accepting: !!key, requests };
  });

  const idOf = (req: FastifyRequest) => {
    const { id } = req.params as { id: string };
    return /^[0-9a-f]{24}$/.test(id) ? id : null;
  };

  app.post("/admin/sarraf-requests/:id/contacted", async (req, reply) => {
    if (!(await maintainerOnly(req, reply))) return reply;
    const id = idOf(req);
    const b = z.object({ contacted: z.boolean() }).strict().safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: "bad request" });
    const r = db.prepare("UPDATE sarraf_requests SET contacted_at = ? WHERE id = ?").run(b.data.contacted ? now() : null, id);
    if (!r.changes) return reply.code(404).send({ error: "not found" });
    return { ok: true };
  });

  app.delete("/admin/sarraf-requests/:id", async (req, reply) => {
    if (!(await maintainerOnly(req, reply))) return reply;
    const id = idOf(req);
    if (!id) return reply.code(400).send({ error: "bad request" });
    const r = db.prepare("DELETE FROM sarraf_requests WHERE id = ?").run(id);
    if (!r.changes) return reply.code(404).send({ error: "not found" });
    return { ok: true };
  });

  return { purge };
}
