/**
 * Donor pledge register: people say what they COULD give if the deposit charge
 * does not cover running costs. A pledge is not a payment.
 *
 *   POST   /pledges            public, rate and size limited
 *   GET    /admin/pledges      maintainer read session
 *   DELETE /admin/pledges/:id  maintainer read session
 *
 * Names and emails are private: nothing here is served without the maintainer's
 * session, and nothing is logged. Off unless FEATURE_DONOR_PLEDGES=1 (the
 * routes and the table do not exist), because the charity registration must be
 * real before anyone is asked.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DB } from "./db.js";
import { tokenBucket } from "./rate-limit.js";

export const PLEDGE_MAX_USD = 10_000_000;
/** Stops a flood from filling the disk; far above any real register. */
export const PLEDGE_MAX_ROWS = 10_000;

// Control and bidi-override characters can make one entry render as another.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/;
const text = (max: number) => z.string().trim().max(max).refine((s) => !UNSAFE.test(s), "control characters");

const pledgeBody = z
  .object({
    name: text(100).optional(),
    email: z.string().trim().max(254).email(),
    amountUsd: z.number().int().min(1).max(PLEDGE_MAX_USD),
    note: text(1000).optional(),
    consent: z.literal(true),
  })
  .strict();

export interface Pledge {
  id: number;
  createdAt: number;
  name: string | null;
  email: string;
  amountUsd: number;
  note: string | null;
}

export interface PledgeDeps {
  db: DB;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer: () => Promise<string | null>;
  now?: () => number;
  maxRows?: number;
}

export function mountPledges(app: FastifyInstance, env: NodeJS.ProcessEnv, deps: PledgeDeps): boolean {
  if (env.FEATURE_DONOR_PLEDGES !== "1") return false;
  console.log("[indexer] FEATURE_DONOR_PLEDGES is on");
  const { db } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const maxRows = deps.maxRows ?? PLEDGE_MAX_ROWS;
  db.exec(`CREATE TABLE IF NOT EXISTS pledges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    name TEXT,
    email TEXT NOT NULL,
    amount_usd INTEGER NOT NULL,
    note TEXT
  )`);
  // Per address, plus one shared bucket against address spraying.
  const perIp = tokenBucket({ burst: 5, perSecond: 5 / 3600, now });
  const global = tokenBucket({ burst: 200, perSecond: 200 / 86_400, now });

  const tooMany = (reply: FastifyReply, retryAfter: number) =>
    reply.code(429).header("retry-after", String(retryAfter)).send({ error: "too many requests" });

  app.post("/pledges", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    const mine = perIp(req.ip);
    if (!mine.ok) return tooMany(reply, mine.retryAfter);
    const b = pledgeBody.safeParse(req.body);
    // The field name only: never echo what was typed.
    if (!b.success) return reply.code(400).send({ error: `invalid ${b.error.issues[0]?.path[0] ?? "request"}` });
    const all = global("all");
    if (!all.ok) return tooMany(reply, all.retryAfter);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM pledges").get() as { n: number };
    if (n >= maxRows) return reply.code(503).send({ error: "the register is full" });
    db.prepare("INSERT INTO pledges (created_at, name, email, amount_usd, note) VALUES (?, ?, ?, ?, ?)").run(
      now(),
      b.data.name || null,
      b.data.email.toLowerCase(),
      b.data.amountUsd,
      b.data.note || null,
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

  app.get("/admin/pledges", async (req, reply) => {
    if (!(await maintainerOnly(req, reply))) return reply;
    const pledges = db
      .prepare("SELECT id, created_at AS createdAt, name, email, amount_usd AS amountUsd, note FROM pledges ORDER BY id DESC")
      .all() as Pledge[];
    return { pledges, totalUsd: pledges.reduce((a, p) => a + p.amountUsd, 0) };
  });

  app.delete("/admin/pledges/:id", async (req, reply) => {
    if (!(await maintainerOnly(req, reply))) return reply;
    const id = (req.params as { id: string }).id;
    if (!/^\d{1,12}$/.test(id)) return reply.code(400).send({ error: "bad id" });
    const r = db.prepare("DELETE FROM pledges WHERE id = ?").run(Number(id));
    if (!r.changes) return reply.code(404).send({ error: "not found" });
    return { ok: true };
  });
  return true;
}
