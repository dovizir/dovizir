/**
 * Who may read addresses and transactions. The privacy rule: only the person's
 * sarraf (and the maintainer) see those; a member or shop reading their own
 * history gets the other side by name (labels.ts), with no address and no
 * transaction hash. A sarraf gets them for its own customers and for other
 * sarrafs (public), not for the strangers its customers trade with.
 *
 * A transfer made straight to an account names both accounts on the public
 * chain, so a @handle beside it tells whose the other one is. It is given only
 * to a reader who may link the two (that person's sarraf, the maintainer);
 * anybody else reads "a member", and a desk, whose screens show accounts, the
 * account of whoever it dealt with. A sealed payment (sealed-activity.ts) is
 * the other way round: the two people in it read each other's @handle, and no
 * account. Their sarrafs, who know their own customer's account and so can find
 * the payment on the chain, read "a member" for somebody else's customer.
 *
 *   GET /member/:addr            balance, sponsor, tx history
 *   GET /member/:addr/activity   recent IOU transfers (consumer home)
 *   GET /sarraf/:addr/activity   desk ledger: history + every holder's balance
 *   GET /sarraf/:addr            public figures; `members` only to the desk itself
 *   GET /snapshot                the certified sarrafs' public figures; `members`
 *                                likewise. A sarraf that is not certified is by
 *                                invitation only: listed to itself and the
 *                                maintainer, never to strangers
 *
 * Who may read the per-person ones:
 *   - the account itself (redacted unless it is a sarraf);
 *   - for /member/*, the member's HOME sarraf (MemberRegistry, from the indexed
 *     events): the sarraf is the privacy layer and already knows its members;
 *   - the deployment's maintainer (ProtocolGuard.maintainer()), for ops.
 *
 * The chain itself stays public: this governs what our service hands out.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { allEvents, type DB } from "./db.js";
import { holderActivity, sarrafActivity } from "./activity.js";
import { membersOf, sponsorOf } from "./derive.js";
import type { Party } from "./labels.js";
import { foldSealed } from "./sealed-activity.js";
import { initSealedPaySchema, madeHere } from "./sealed-pay.js";
import { memberView, sarrafView, snapshot, type SarrafView } from "./store.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte hex address");

export interface PrivateReadsDeps {
  db: DB;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  /** ProtocolGuard.maintainer(); null/throw = unknown (no maintainer bypass). */
  maintainer: () => Promise<string | null>;
  /** Names the other side of a transfer. */
  partyOf: (account: string) => Party;
  /** A desk (certified or with members): reads its own ledger in full. */
  isSarraf: (account: string) => boolean;
  now?: () => number; // seconds
}

/** An opaque row id, so a redacted list still has stable keys. */
const ref = (txHash: string, i: number) => createHash("sha256").update(`${txHash}:${i}`).digest("hex").slice(0, 16);

export function registerPrivateReads(app: FastifyInstance, deps: PrivateReadsDeps): void {
  const unauth = { error: "sign in to read: POST /session/challenge, then /session" };
  initSealedPaySchema(deps.db);
  const made = madeHere(deps.db);
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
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
    const home = homeSarrafMayRead && sponsorOf(events, target) === who;
    const maintainer = await isMaintainer(who);
    if (who !== target && !home && !maintainer)
      return { done: reply.code(403).send({ error: "you can only read your own activity (or your members')" }) };
    const desk = home || deps.isSarraf(who);
    const customers = desk && !maintainer ? new Set(membersOf(events, who)) : null;
    /** May this reader know whose account this is (and so have both the name and the address)? */
    const shows = (other: string) => {
      const o = other.toLowerCase();
      return maintainer || (desk && (o === ZERO || o === who || customers!.has(o) || deps.isSarraf(o)));
    };
    const sealed = foldSealed(events, made);
    /** The other side of one row: its name, and whether its account goes with it. `own`: the target's own transfer. */
    const side = (other: string, row: { sealed?: boolean }, own = true): { party: Party; account: boolean } => {
      const linked = shows(other);
      if (sealed.contracts.has(other.toLowerCase())) return { party: { kind: "waiting" }, account: linked };
      const p = deps.partyOf(other);
      const mine = who === target && own;
      return {
        party: p.kind !== "member" || linked || (mine && row.sealed) ? p : { kind: "member", handle: null },
        account: linked || (desk && mine && !row.sealed),
      };
    };
    return { target: parsed.data, events, told: sealed.events, shows, side };
  }

  app.get("/member/:addr", async (req, reply) => {
    const g = await gate(req, reply, true);
    if ("done" in g) return g.done;
    const view = memberView(g.events, g.target, g.told);
    return {
      ...view,
      history: view.history.map((h, i) => {
        const { party, account } = g.side(h.counterparty, h);
        return {
          ref: ref(h.txHash, i),
          direction: h.direction,
          amount: h.amount,
          blockNumber: h.blockNumber,
          blockTime: h.blockTime,
          party,
          ...(account ? { counterparty: h.counterparty, txHash: h.txHash, trancheId: h.trancheId } : {}),
        };
      }),
    };
  });

  app.get("/member/:addr/activity", async (req, reply) => {
    const g = await gate(req, reply, true);
    if ("done" in g) return g.done;
    const limit = Number((req.query as { limit?: string }).limit ?? 20) || 20;
    const rows = holderActivity(g.told, g.target, limit);
    return {
      holder: g.target,
      transfers: rows.map((t, i) => {
        const { party, account } = g.side(t.counterparty, t);
        return {
          ref: ref(t.txHash, i),
          direction: t.direction,
          amount: t.amount,
          blockNumber: t.blockNumber,
          party,
          ...(account ? { counterparty: t.counterparty, txHash: t.txHash, id: t.id, blockTime: t.blockTime } : {}),
        };
      }),
    };
  });

  app.get("/sarraf/:addr/activity", async (req, reply) => {
    const g = await gate(req, reply, false);
    if ("done" in g) return g.done;
    const a = sarrafActivity(g.events, g.target, 200, g.told);
    return {
      ...a,
      history: a.history.map(({ counterparty, txHash, sealed, ...row }, i) => {
        const head = { ref: ref(txHash, i), ...row };
        if (counterparty === undefined) return { ...head, txHash };
        const { party, account } = g.side(counterparty, { sealed }, row.kind === "sent" || row.kind === "returned");
        return { ...head, party, ...(account ? { counterparty, txHash } : {}) };
      }),
      // No handle either: a handle next to a balance finds the account on chain.
      circulation: a.circulation.map(({ holder, ...row }) => (g.shows(holder) ? { holder, ...row } : row)),
    };
  });

  // ------------------------------------------- books: public figures only

  const strip = (v: SarrafView, who: string | null, maintainer: boolean) => {
    if (maintainer || who === v.sarraf) return v;
    const { members: _members, ...rest } = v;
    return rest;
  };

  app.get("/sarraf/:addr", async (req, reply) => {
    const parsed = addr.safeParse((req.params as { addr: string }).addr);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const who = deps.reader(req);
    return strip(sarrafView(allEvents(deps.db), parsed.data, now()), who, !!who && (await isMaintainer(who)));
  });

  app.get("/snapshot", async (req) => {
    const who = deps.reader(req);
    const maintainer = !!who && (await isMaintainer(who));
    const s = snapshot(deps.db, now());
    return { ...s, sarrafs: s.sarrafs.filter((v) => v.certifiedOnChain || maintainer || who === v.sarraf).map((v) => strip(v, who, maintainer)) };
  });
}
