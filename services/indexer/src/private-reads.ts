/**
 * Per-person history reads, behind the read session (DECISION NEEDED, PR
 * "private activity"):
 *
 *   GET /member/:addr            balance, sponsor, tx history
 *   GET /member/:addr/activity   recent IOU transfers (consumer home)
 *   GET /sarraf/:addr/activity   desk ledger: history + every holder's balance
 *   GET /courier/:addr           settled / cancelled offline notes (v1.1)
 *
 * Who may read:
 *   - the account itself (a member its own data; a sarraf its own ledger);
 *   - for /member/*, the member's HOME sarraf (MemberRegistry, from the indexed
 *     events): the sarraf is the privacy layer and already knows its members;
 *   - the deployment's maintainer (ProtocolGuard.maintainer()), for ops.
 *
 * This removes the one-call aggregation only. Every row is derived from public
 * chain logs, which anyone can still scan with eth_getLogs.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { allEvents, type DB } from "./db.js";
import { holderActivity, sarrafActivity } from "./activity.js";
import { courierActivity } from "./courier.js";
import { sponsorOf } from "./derive.js";
import { memberView } from "./store.js";

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte hex address");

export interface PrivateReadsDeps {
  db: DB;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  /** ProtocolGuard.maintainer(); null/throw = unknown (no maintainer bypass). */
  maintainer: () => Promise<string | null>;
}

export function registerPrivateReads(app: FastifyInstance, deps: PrivateReadsDeps): void {
  const unauth = { error: "sign in to read: POST /session/challenge, then /session" };
  const isMaintainer = async (who: string) => {
    try {
      const m = await deps.maintainer();
      return !!m && m.toLowerCase() === who;
    } catch {
      return false;
    }
  };

  /** 400 / 401 / 403, or the parsed address and the events to serve it from. */
  async function gate(
    req: { params: unknown; headers: Record<string, unknown> },
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
    homeSarrafMayRead: boolean,
  ) {
    const parsed = addr.safeParse((req.params as { addr: string }).addr);
    if (!parsed.success) return { done: reply.code(400).send({ error: parsed.error.message }) };
    const who = deps.reader(req);
    if (!who) return { done: reply.code(401).send(unauth) };
    const target = parsed.data.toLowerCase();
    const events = allEvents(deps.db);
    const ok =
      who === target ||
      (homeSarrafMayRead && sponsorOf(events, target) === who) ||
      (await isMaintainer(who));
    if (!ok) return { done: reply.code(403).send({ error: "you can only read your own activity (or your members')" }) };
    return { target: parsed.data, events };
  }

  app.get("/member/:addr", async (req, reply) => {
    const g = await gate(req, reply, true);
    if ("done" in g) return g.done;
    return memberView(g.events, g.target);
  });

  app.get("/member/:addr/activity", async (req, reply) => {
    const g = await gate(req, reply, true);
    if ("done" in g) return g.done;
    const limit = Number((req.query as { limit?: string }).limit ?? 20) || 20;
    return { holder: g.target, transfers: holderActivity(g.events, g.target, limit) };
  });

  app.get("/sarraf/:addr/activity", async (req, reply) => {
    const g = await gate(req, reply, false);
    if ("done" in g) return g.done;
    return sarrafActivity(g.events, g.target);
  });

  app.get("/courier/:addr", async (req, reply) => {
    const g = await gate(req, reply, false);
    if ("done" in g) return g.done;
    return { notes: courierActivity(g.events, g.target) };
  });
}
