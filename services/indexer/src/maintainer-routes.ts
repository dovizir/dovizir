/**
 * The maintainer app's API. Facts only: no calldata, nothing that acts.
 *
 *   GET  /maintainer/decisions?state=open|closed   the maintainer (all kinds), the business
 *                                                  approver (business checks), or the
 *                                                  collector's token (OPEN business checks)
 *   POST /maintainer/decisions/:id/ack             whoever decides that kind: stops its alerts
 *   POST /maintainer/decisions/:id/evidence        the collector's token: adds evidence to an
 *                                                  open business check, and changes nothing else
 *
 * Both roles are addresses read from the chain; the session is the app's usual
 * read session, and the collector's token is not one. Evidence is text from
 * strangers' web pages: length-limited, cleared of control and direction
 * characters, https links only, always served as JSON, and never interpreted:
 * the recommendation is a field of its own.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  BUSINESS_DECISION_KINDS,
  MAINTAINER_DECISION_KINDS,
  MAINTAINER_EVIDENCE_LIMITS as LIMITS,
  type MaintainerDecisionKind,
  type MaintainerDecisionsReply,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import { decidesKinds, type Roles } from "./maintainer-alerts.js";
import { acknowledge, addEvidence, getDecision, listDecisions } from "./maintainer-store.js";
import { tokenBucket } from "./rate-limit.js";

const WEEK = 7 * 86_400;

type Collector = (req: { headers: Record<string, unknown> }) => boolean;
const digest = (s: string) => createHash("sha256").update(s).digest();

/** Does a request carry this token? Equal-length digests: neither the length nor a matching prefix shows in the time. */
export function collectorOf(token: string): Collector {
  const want = digest(token);
  return ({ headers: { authorization: h } }) => typeof h === "string" && h.startsWith("Bearer ") && timingSafeEqual(digest(h.slice(7)), want);
}

/** The setting MAINTAINER_COLLECTOR_TOKEN. Unset, or so short that it could be guessed: there is no collector. */
export function collectorFrom(setting: string | undefined, warn: (m: string) => void): Collector | undefined {
  const token = setting?.trim();
  if (!token) return undefined;
  if (token.length >= 32) return collectorOf(token);
  warn("MAINTAINER_COLLECTOR_TOKEN is shorter than 32 characters: there is no evidence collector");
  return undefined;
}

export interface MaintainerRouteDeps {
  db: DB;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  /** From the chain. `approver` undefined: it could not be read. Null: nobody. */
  roles: () => Promise<{ maintainer: string | null; approver: string | null | undefined }>;
  /** Is it the evidence collector asking? Absent: there is none. */
  collector?: Collector;
  /** The chain's clock, by which `dueAt` is meant. */
  now: () => number;
  /** Ours. */
  wall?: () => number;
}

/** Control characters, and those that turn or hide text. ZWNJ stays: Persian needs it. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g;
export const plainText = (s: string) => s.replace(UNSAFE, " ").trim();

function httpsOnly(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !/[\s"'<>\\]/.test(raw);
  } catch {
    return false;
  }
}

const evidenceBody = z
  .object({
    evidence: z
      .array(
        z
          .object({
            check: z.string().regex(/^[a-z0-9-]{1,40}$/),
            verdict: z.enum(["ok", "problem", "unknown"]),
            found: z.string().max(LIMITS.found).transform(plainText),
            url: z.string().max(LIMITS.url).refine(httpsOnly, "https links only").optional(),
            checkedAt: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1)
      .max(LIMITS.perPost),
    recommendation: z.enum(["approve", "reject", "look"]).nullable(),
  })
  .strict();

export function registerMaintainerRoutes(app: FastifyInstance, deps: MaintainerRouteDeps): void {
  const { db } = deps;
  const wall = deps.wall ?? (() => Math.floor(Date.now() / 1000));
  const isCollector: Collector = (req) => deps.collector?.(req) === true;
  const wrongTokens = tokenBucket({ burst: 10, perSecond: 0.05, now: wall });
  const collecting = tokenBucket({ burst: 60, perSecond: 0.5, now: wall });
  const wait = (reply: FastifyReply, retryAfter: number) =>
    reply.code(429).header("retry-after", String(retryAfter)).send({ error: "too many requests, retry later" });
  const priv = (reply: FastifyReply) => reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");

  /** What the caller may see and what they decide, or the refusal already sent. */
  async function role(req: FastifyRequest, reply: FastifyReply): Promise<{ sees: readonly MaintainerDecisionKind[]; decides: MaintainerDecisionKind[] } | null> {
    const who = deps.reader(req as never)?.toLowerCase();
    if (!who) {
      reply.code(401).send({ error: "sign in to read: POST /session/challenge, then /session" });
      return null;
    }
    const r = await deps.roles();
    const maintainer = r.maintainer?.toLowerCase() ?? null;
    const approver = r.approver?.toLowerCase() ?? null;
    const roles: Roles = { maintainer, approver };
    const decides = decidesKinds(roles).get(who) ?? [];
    if (who === maintainer) {
      // Approver unknown: the business kinds are not the maintainer's to acknowledge.
      return {
        sees: MAINTAINER_DECISION_KINDS,
        decides: r.approver === undefined ? decides.filter((k) => !BUSINESS_DECISION_KINDS.includes(k)) : decides,
      };
    }
    if (who === approver) return { sees: BUSINESS_DECISION_KINDS, decides };
    if (!maintainer || r.approver === undefined) reply.code(503).send({ error: "roles unknown (chain unreachable)" });
    else reply.code(403).send({ error: "maintainer or business approver only" });
    return null;
  }

  app.get("/maintainer/decisions", async (req, reply) => {
    priv(reply);
    const state = z.enum(["open", "closed"]).default("open").safeParse((req.query as { state?: string }).state).data;
    let sees: readonly MaintainerDecisionKind[];
    if (isCollector(req)) {
      const rl = collecting("read");
      if (!rl.ok) return wait(reply, rl.retryAfter);
      if (state !== "open") return reply.code(403).send({ error: "the collector reads open business checks only" });
      sees = BUSINESS_DECISION_KINDS;
    } else {
      const me = await role(req, reply);
      if (!me) return reply;
      if (!state) return reply.code(400).send({ error: "state is open or closed" });
      sees = me.sees;
    }
    return { decisions: listDecisions(db, state, sees), now: deps.now() } satisfies MaintainerDecisionsReply;
  });

  app.post("/maintainer/decisions/:id/ack", { bodyLimit: 1024 }, async (req, reply) => {
    priv(reply);
    const me = await role(req, reply);
    if (!me) return reply;
    const d = getDecision(db, (req.params as { id: string }).id);
    if (!d || !me.sees.includes(d.kind)) return reply.code(404).send({ error: "no such decision" });
    if (!me.decides.includes(d.kind)) return reply.code(403).send({ error: "the business approver acknowledges this one" });
    acknowledge(db, d.id, deps.now());
    return { ok: true };
  });

  app.post("/maintainer/decisions/:id/evidence", { bodyLimit: 128 * 1024 }, async (req, reply) => {
    priv(reply);
    if (!deps.collector) return reply.code(503).send({ error: "evidence is not configured" });
    if (!isCollector(req)) {
      const rl = wrongTokens(req.ip);
      return rl.ok ? reply.code(401).send({ error: "collector token required" }) : wait(reply, rl.retryAfter);
    }
    const rl = collecting("post");
    if (!rl.ok) return wait(reply, rl.retryAfter);
    const b = evidenceBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const t = wall();
    if (b.data.evidence.some((e) => e.checkedAt > t + 300 || e.checkedAt < t - WEEK))
      return reply.code(400).send({ error: "checkedAt is not within the last week" });
    const { id } = req.params as { id: string };
    // Any other kind is answered like one that does not exist.
    const kind = getDecision(db, id)?.kind;
    const r = kind && BUSINESS_DECISION_KINDS.includes(kind) ? addEvidence(db, id, b.data.evidence, b.data.recommendation) : "not-open";
    if (r === "not-open") return reply.code(404).send({ error: "no such open business check" });
    if (r === "full") return reply.code(409).send({ error: "this decision holds no more evidence" });
    return { ok: true };
  });
}
