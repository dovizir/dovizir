/**
 * Disputes on a toman part (stage 5): the routes. toman-disputes.ts keeps the
 * records, toman-evidence.ts reads the part's history from the escrow, and
 * toman-evidence-pdf.ts prints the evidence file.
 *
 *   GET  /toman/disputes                              my disputes (a side), and the ones I judge (a sarraf)
 *   GET  /toman/judging                               a sarraf: does it judge, how many do
 *   GET  /toman/disputes/:deal/:part                  one part, as my side (or the judge) sees it
 *   POST /toman/disputes/:deal/:part/evidence         a side: an image or a note → its fingerprint for the escrow
 *   GET  /toman/disputes/:deal/:part/evidence/:id     an evidence image (the sides, the judges, the deal's sarraf)
 *   GET  /toman/disputes/:deal/:part/receipt/:n       the part's receipt image (the same)
 *   POST /toman/disputes/:deal/:part/decision         the judge whose turn it is: the division + written reason → its fingerprint
 *   POST /toman/disputes/:deal/:part/split            a side shares its signed split (EIP-712, checked here first)
 *   POST /toman/disputes/:deal/:part/not-received     the receiver's signed "not received", sent by the keeper's key (RELAYS_PER_DAY)
 *   POST /toman/disputes/:deal/:part/sync             re-read the escrow (after a step)
 *   GET  /toman/disputes/:deal/:part/pdf              the Persian evidence file, built now (so after every step)
 *
 * The escrow decides who is a side and who judges: every route reads the part
 * again. Members and shops never see an address or a transaction; the one
 * exception is the refuse-a-judge call their own app sends (as `fund` in the
 * other flows). Sarraf desks (the judges, the deal's sarraf) see addresses.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { encodeFunctionData, type Hex } from "viem";
import { buildTomanNotReceivedTypedData, buildTomanSplitTypedData, tomanEscrowAbi } from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { TypedDataVerifier } from "@dovizir/sdk";
import { verifySigned } from "./auth.js";
import type { DataKey } from "./toman-crypto.js";
import type { TomanAnswers } from "./toman-answers.js";
import { MIN_STRANGER_PART, NotSent, type NotReceivedRelay } from "./toman-escrow-chain.js";
import { parseImage, receiptHashOf } from "./toman-sales.js";
import {
  dealContext,
  disputeCursor,
  disputesOf,
  evidenceById,
  evidenceContent,
  evidenceOfPart,
  EVIDENCE_WINDOW,
  fingerprintTaken,
  getDispute,
  initDisputeSchema,
  JUDGE_WINDOW,
  MAX_NOTE,
  MIN_REASON,
  noteHashOf,
  openDisputes,
  putSplitOffer,
  reasonByHash,
  setDisputeCursor,
  pendDispute,
  pendingDisputes,
  unpendDispute,
  splitOffers,
  storeEvidence,
  storeReason,
  unanswered,
  upsertDispute,
  ZERO,
  type ChainDeal,
  type ChainPart,
  type DealContext,
  type DisputeChain,
} from "./toman-disputes.js";
import { evidenceFile, historyOf, namer, sideOf, type Naming } from "./toman-evidence.js";
import { renderEvidencePdf } from "./toman-evidence-pdf.js";
import { checkedName, type Deployment } from "./toman-store.js";

export interface TomanDisputeDeps extends Naming {
  db: DB;
  d: Deployment;
  key: DataKey | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  isSarraf: (account: string) => boolean;
  chain: DisputeChain | null;
  verifier: TypedDataVerifier;
  /** A deal the server recorded (a sale, purchase or order): disputes of others' deals are not ours to show. */
  known: (dealId: bigint) => boolean;
  /** Re-read the flow's own record of the deal (a closed part moves the sale / purchase / order). */
  syncDeal: (dealId: bigint) => Promise<void>;
  /** First block of the Disputed scan (the deployment's start block). */
  scanFrom: bigint;
  now: () => number;
  limited: (who: string, reply: FastifyReply) => boolean;
  /** Deadlines and answer speed (toman-answers.ts). */
  answers?: TomanAnswers;
  /** Sends a signed "not received" from the keeper's own key; absent = only the receiver's own app can send it. */
  relay?: NotReceivedRelay | null;
}

type Role = "payer" | "confirmer" | "judge" | "sarraf";
const lc = (a: string) => a.toLowerCase();
const str = (x: bigint) => x.toString();
/** Most evidence items one side keeps per part (each is one escrow step). */
export const MAX_EVIDENCE_PER_SIDE = 10;
/** Most "not received" answers the keeper's key pays for, per account in 24 hours: one for every part of a full deal. */
export const RELAYS_PER_DAY = 12;
/**
 * Most it pays for in 24 hours for everybody together: a new account costs
 * nothing, so the limit per account alone bounds nothing. Deals the server did
 * not record have a small share of their own, so worthless ones opened straight
 * in the escrow cannot use up what real deals need.
 */
export const RELAYS_ALL_PER_DAY = { known: 100, stranger: 24 };

const ids = z.object({ deal: z.string().regex(/^\d{1,30}$/).transform(BigInt), part: z.string().regex(/^\d{1,2}$/).transform(Number) });
const evidenceBody = z
  .object({
    image: z.string().max(5_000_000).optional(),
    text: z.string().max(MAX_NOTE).optional(),
  })
  .strict()
  .refine((b) => (b.image ? 1 : 0) + (b.text ? 1 : 0) === 1, "one image or one note");
const amount = z.string().regex(/^\d{1,30}$/, "USDT base units, digits only").transform(BigInt);
const decisionBody = z.object({ toPayee: amount, text: z.string().min(MIN_REASON).max(MAX_NOTE) }).strict();
const splitBody = z.object({ toPayee: amount, signature: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/) }).strict();
const notReceivedBody = z
  .object({
    reason: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    signature: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/),
  })
  .strict();
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const PDF_WINDOW_S = 600;
const PDF_PER_WINDOW = 10;

export function registerTomanDisputeRoutes(app: FastifyInstance, deps: TomanDisputeDeps) {
  const { db, key, now } = deps;
  initDisputeSchema(db);
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };

  interface Loaded {
    ctx: DealContext;
    deal: ChainDeal;
    part: ChainPart;
    head: { number: bigint; timestamp: number };
    role: Role | null;
  }

  function roleOf(who: string, deal: ChainDeal, part: ChainPart): Role | null {
    if (who === ZERO) return null; // in the escrow zero is an empty field, not a person
    if (who === part.payer) return "payer";
    if (who === part.confirmer) return "confirmer";
    if (part.state === "disputed" && (who === part.judge1 || who === part.judge2)) return "judge";
    // A judge keeps reading the case it decided (its reason is in the file); a refused one does not.
    if (part.state === "closed" && (who === part.judge1 || who === part.judge2) && deps.isSarraf(who)) return "judge";
    if (who === deal.sarraf) return "sarraf";
    return null;
  }

  /** The part as the chain says now, and the caller's role in it. Replies (and returns null) when it cannot. */
  async function load(params: unknown, who: string | null, reply: FastifyReply): Promise<(Loaded & { dealId: bigint; partId: number }) | null> {
    if (!who) return reply.code(401).send(unauth), null;
    const p = ids.safeParse(params);
    if (!p.success) return reply.code(404).send({ error: "no such dispute" }), null;
    if (!deps.chain || !key) return reply.code(503).send({ error: "toman disputes are off here" }), null;
    const { deal: dealId, part: partId } = p.data;
    const ctx = deps.known(dealId) ? dealContext(db, key, dealId) : null;
    if (!ctx) return reply.code(404).send({ error: "no such dispute" }), null;
    let deal: ChainDeal, part: ChainPart, head: Loaded["head"];
    try {
      deal = await deps.chain.deal(dealId);
      if (partId >= deal.parts) return reply.code(404).send({ error: "no such dispute" }), null;
      [part, head] = await Promise.all([deps.chain.part(dealId, partId), deps.chain.head()]);
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" }), null;
    }
    const role = roleOf(lc(who), deal, part);
    if (!role) return reply.code(404).send({ error: "no such dispute" }), null;
    return { ctx, deal, part, head, role, dealId, partId };
  }

  /** The view, or 503 when the escrow's history cannot be read now. */
  async function shown(reply: FastifyReply, w: string, x: Loaded & { dealId: bigint; partId: number }) {
    try {
      return reply.send(await view(w, x));
    } catch (e) {
      console.log(`[toman] dispute view ${x.dealId}/${x.partId}: ${(e as Error).name}`);
      return reply.code(503).send({ error: "the escrow cannot be read now; try again" });
    }
  }
  const roleName = (a: string, deal: ChainDeal) => (a === deal.customer ? "customer" : a === deal.sarraf ? "sarraf" : "representative");

  async function view(who: string, x: Loaded & { dealId: bigint; partId: number }) {
    const { ctx, deal, part, head, role, dealId, partId } = x;
    const names = namer(db, key, deps, deal);
    // Without its history a dispute would show without the other side's evidence
    // or the decision: no view at all (503) rather than a partial one.
    const logs = await deps.chain!.logs(dealId, ctx.escrowBlock);
    const h = historyOf(logs, partId, deal, part, names);
    const side = sideOf(who, part);
    const t = head.timestamp;
    const disputedAt = part.disputedAt || null;
    const evidenceUntil = disputedAt ? disputedAt + EVIDENCE_WINDOW : null;
    const inEvidence = evidenceUntil !== null && t < evidenceUntil;
    const party = role === "payer" || role === "confirmer";
    const desk = role === "judge" || role === "sarraf";
    const open = part.state === "sent" || part.state === "disputed" || part.state === "undecided";
    const turns = ([1, 2] as const)
      .map((slot) => {
        const j = slot === 1 ? part.judge1 : part.judge2;
        if (j === ZERO || !disputedAt) return null;
        const from = disputedAt + EVIDENCE_WINDOW + (slot - 1) * JUDGE_WINDOW;
        const until = from + JUDGE_WINDOW;
        return {
          slot,
          name: names(j),
          isMe: j === who,
          turn: part.state !== "disputed" ? "over" : part.judgeNow === j ? "now" : t < from ? "later" : "over",
          from,
          until,
          ...(desk ? { address: j } : {}),
        };
      })
      .filter((j) => !!j);
    const refusedByMe = side === "payer" ? part.refusedByPayer : side === "confirmer" ? part.refusedByConfirmer : ZERO;
    const refusedByOther = side === "payer" ? part.refusedByConfirmer : side === "confirmer" ? part.refusedByPayer : ZERO;
    const canRefuse = party && part.state === "disputed" && inEvidence && refusedByMe === ZERO && part.judge1 !== ZERO && part.drawBlock === 0n;
    const stored = evidenceOfPart(db, dealId, partId);
    const onChain = new Map(h.evidence.map((e) => [e.hash, e]));
    const evidence = stored
      // A side's own items that never reached the escrow show to that side only ("not sent").
      .filter((e) => onChain.has(e.hash) || e.by === who)
      .map((e) => {
        const c = e.kind === "note" ? evidenceContent(db, key, e.id) : null;
        const ev = onChain.get(e.hash);
        return {
          id: e.id,
          side: sideOf(e.by, part),
          mine: e.by === who,
          kind: e.kind,
          ...(c?.kind === "note" ? { text: c.text } : {}),
          at: ev?.at ?? e.createdAt,
          onChain: !!ev,
          hasImage: e.kind === "image" && !e.purged,
          order: ev ? h.evidence.indexOf(ev) : h.evidence.length,
        };
      })
      // In the escrow's order; not-yet-sent items last.
      .sort((a, b) => a.order - b.order || a.at - b.at)
      .map(({ order: _o, ...e }) => e);
    // Evidence on chain that the server does not hold (sent from elsewhere): its fingerprint only, for the desks.
    const foreign = h.evidence.filter((e) => !stored.some((s) => s.hash === e.hash)).length;
    const receipts = ctx.receipts(partId).map((r, n) => ({ n, by: r.by, codeLabel: r.codeLabel, code: r.code, hasImage: !!r.bytes, at: h.sentAt?.at ?? r.at })); // the escrow's clock, like every other time here
    const offers = splitOffers(db, dealId, partId);
    const mine = offers.find((o) => o.by === who) ?? null;
    const theirs = party ? (offers.find((o) => o.by !== who && (o.by === part.payer || o.by === part.confirmer)) ?? null) : null;
    const reason = h.decision?.ref ? reasonByHash(db, key, h.decision.ref) : null;
    const customerName = key ? names(deal.customer) : null;
    const checked = key ? checkedName(db, key, deal.customer, deps.homeOf(deal.customer)) : null;
    const rep = part.payer === deal.customer ? part.confirmer : part.payer;
    return {
      dealId: str(dealId),
      partId,
      parts: deal.parts,
      flow: ctx.flow,
      ref: ctx.ref,
      role,
      side,
      state: part.state,
      reason: disputedAt ? part.reason : null,
      openedBy: h.openedBy === null || h.openedBy === "auto" ? h.openedBy : h.openedBy === (side ?? (deal.owner === who ? "owner" : null)) ? "me" : h.openedBy === "owner" ? "owner" : "other",
      usdt: str(part.amount),
      toman: ctx.partToman(partId, part.amount)?.toString() ?? null,
      rate: str(ctx.rate),
      sides: { payer: roleName(part.payer, deal), confirmer: roleName(part.confirmer, deal), payee: roleName(part.payee, deal), owner: roleName(deal.owner, deal) },
      customer: { name: customerName, handle: deps.handleOf(deal.customer), checked: checked ? { by: deps.sarrafName(checked.sarraf), method: checked.method, at: checked.checkedAt } : null },
      representative: { name: names(rep), handle: deps.handleOf(rep), isSarraf: rep === deal.sarraf },
      sarraf: { name: deps.sarrafName(deal.sarraf), handle: deps.handleOf(deal.sarraf) },
      chainNow: t,
      sentAt: h.sentAt?.at ?? (part.state === "sent" ? part.since : null),
      // What the receiver's silence does, and exactly when (the escrow's own answer: paused time is in it).
      confirmBy: part.state === "sent" ? part.due : null,
      onSilence: part.state === "sent" ? (part.silenceReleases ? "release" : "dispute") : null,
      // Nobody answered in time: it counts as received, and "not received" still stops it until the payout.
      counted: part.state === "confirmed" && unanswered(part),
      paused: part.state === "sent" && (deps.answers?.open(dealId, partId)?.paused ?? false),
      // The payer, waiting for a representative or sarraf: how fast they usually answer (never a customer's).
      usuallyAnswers: part.state === "sent" && role === "payer" && part.confirmer !== deal.customer ? (deps.answers?.speed(part.confirmer) ?? null) : null,
      disputedAt,
      evidenceUntil,
      judges: turns,
      refused: { byMe: refusedByMe !== ZERO ? names(refusedByMe) : null, byOther: refusedByOther !== ZERO ? names(refusedByOther) : null },
      drawPending: part.state === "disputed" && part.drawBlock !== 0n,
      evidence,
      foreignEvidence: foreign,
      receipts,
      offers: { mine: mine ? { toPayee: str(mine.toPayee) } : null, theirs: theirs ? { toPayee: str(theirs.toPayee), signature: theirs.signature } : null },
      result: h.result ? { toPayee: str(h.result.toPayee), toOwner: str(h.result.toOwner), by: h.result.by, reason: reason?.text ?? null } : null,
      steps: h.steps.map((s) => ({ kind: s.kind, at: s.at, by: s.by.role, slot: s.by.slot ?? null, reason: s.reason ?? null, amounts: s.amounts ?? null })),
      can: {
        // The sarraf whose hawala a representative sells too: it is the one who would lose it.
        dispute: unanswered(part) && (party || deal.owner === who),
        addEvidence: party && (part.state === "disputed" || part.state === "undecided") && inEvidence && stored.filter((e) => e.by === who).length < MAX_EVIDENCE_PER_SIDE,
        giveWay: party && open && part.state !== "sent" ? (role === "payer" ? "return" : "confirm") : null,
        refuse: canRefuse,
        split: party && (part.state === "disputed" || part.state === "undecided"),
        decide: role === "judge" && part.state === "disputed" && part.judgeNow === who,
        draw: part.state === "disputed" && part.drawBlock !== 0n && head.number > part.drawBlock,
        pdf: disputedAt !== null,
      },
      // The refuse-a-judge calls the side's own app sends (the only addresses a side's app holds; never shown).
      ...(canRefuse
        ? {
            refuseCalls: turns.map((j) => ({
              slot: j!.slot,
              to: deps.chain!.address,
              data: encodeFunctionData({ abi: tomanEscrowAbi, functionName: "refuseJudge", args: [dealId, BigInt(partId), (j!.slot === 1 ? part.judge1 : part.judge2) as Hex] }),
            })),
          }
        : {}),
      ...(desk ? { desk: { escrow: deps.chain!.address, payer: part.payer, confirmer: part.confirmer, payee: part.payee, owner: deal.owner } } : {}),
    };
  }

  // ------------------------------------------------------------------ sync

  /** Record (or update) one disputed part; false while its deal is not linked here yet (retry later). */
  async function refreshOne(dealId: bigint, partId: number): Promise<boolean> {
    if (!deps.chain) return true;
    const ctx = dealContext(db, key, dealId);
    if (!ctx) return false;
    const [deal, part] = await Promise.all([deps.chain.deal(dealId), deps.chain.part(dealId, partId)]);
    if (part.disputedAt === 0) return true;
    const before = getDispute(db, dealId, partId);
    upsertDispute(db, {
      escrowId: dealId,
      part: partId,
      flow: ctx.flow,
      dealRef: ctx.ref,
      payer: part.payer,
      confirmer: part.confirmer,
      sarraf: deal.sarraf,
      judge1: part.judge1 === ZERO ? "" : part.judge1,
      judge2: part.judge2 === ZERO ? "" : part.judge2,
      state: part.state,
      disputedAt: part.disputedAt,
      updatedAt: now(),
    });
    if (before && before.state !== part.state && (part.state === "closed" || part.state === "confirmed")) await deps.syncDeal(dealId).catch(() => {});
    return true;
  }
  /** Try a dispute the scan saw; one that cannot be recorded now is kept and retried (never skipped by the cursor). */
  async function tryRecord(dealId: bigint, partId: number): Promise<boolean> {
    const done = deps.known(dealId) && (await refreshOne(dealId, partId).catch(() => false));
    if (done) unpendDispute(db, dealId, partId);
    else pendDispute(db, dealId, partId, now());
    return done;
  }

  /** New disputes from the escrow's events, then every open one (server.ts runs it every few seconds). */
  async function syncAll(dealId?: bigint): Promise<void> {
    if (!deps.chain) return;
    try {
      let from = disputeCursor(db) ?? deps.scanFrom;
      for (let i = 0; i < 20; i++) {
        const { hits, next } = await deps.chain.disputedFrom(from);
        for (const h of hits) await tryRecord(h.dealId, h.partId);
        setDisputeCursor(db, next);
        if (next === from) break;
        from = next;
        if (hits.length === 0 && next > (await deps.chain.head()).number) break;
      }
    } catch (e) {
      console.log(`[toman] dispute scan: ${(e as Error).name}`);
    }
    // Retry what the scan could not record; a deal still unknown after 30 days is not one of ours.
    for (const p of pendingDisputes(db)) {
      if (dealId !== undefined && p.dealId !== dealId) continue;
      if (!(await tryRecord(p.dealId, p.partId)) && p.since < now() - 30 * 86_400) unpendDispute(db, p.dealId, p.partId);
    }
    const list = openDisputes(db).filter((r) => dealId === undefined || r.escrowId === dealId);
    for (const r of list) await refreshOne(r.escrowId, r.part).catch((e) => console.log(`[toman] dispute ${r.escrowId}/${r.part}: ${(e as Error).name}`));
  }

  // ------------------------------------------------------------------ routes

  app.get("/toman/disputes", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const w = lc(who);
    const sarraf = deps.isSarraf(w);
    const list = disputesOf(db, w).map((r) => {
      const role: Role = r.payer === w ? "payer" : r.confirmer === w ? "confirmer" : r.judge1 === w || r.judge2 === w ? "judge" : "sarraf";
      const ctx = dealContext(db, key, r.escrowId);
      return {
        dealId: str(r.escrowId),
        partId: r.part,
        flow: r.flow,
        state: r.state,
        role,
        judgeSlot: role === "judge" ? (r.judge1 === w ? 1 : 2) : null,
        disputedAt: r.disputedAt,
        toman: ctx?.partToman(r.part, 0n)?.toString() ?? null,
      };
    });
    let judging: { on: boolean; pool: number } | null = null;
    if (sarraf && deps.chain) {
      try {
        const [on, pool] = await Promise.all([deps.chain.isJudging(w), deps.chain.poolSize()]);
        judging = { on, pool };
      } catch {
        judging = null;
      }
    }
    return { disputes: list, ...(sarraf ? { judging } : {}) };
  });

  app.get("/toman/judging", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!deps.isSarraf(lc(who))) return reply.code(403).send({ error: "sarrafs only" });
    if (!deps.chain) return reply.code(503).send({ error: "toman disputes are off here" });
    try {
      const [on, pool] = await Promise.all([deps.chain.isJudging(lc(who)), deps.chain.poolSize()]);
      return { on, pool, escrow: deps.chain.address };
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
  });

  app.get("/toman/disputes/:deal/:part", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    return shown(reply, lc(who!), x);
  });

  app.post("/toman/disputes/:deal/:part/sync", async (req, reply) => {
    const who = deps.reader(req);
    if (who && deps.limited(lc(who), reply)) return reply;
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    await refreshOne(x.dealId, x.partId).catch(() => {});
    await deps.syncDeal(x.dealId).catch(() => {});
    const y = await load(req.params, who, reply);
    if (!y) return reply;
    return shown(reply, lc(who!), y);
  });

  app.post("/toman/disputes/:deal/:part/evidence", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    const w = lc(who!);
    if (x.role !== "payer" && x.role !== "confirmer") return reply.code(403).send({ error: "only the two sides add evidence" });
    if (deps.limited(w, reply)) return reply;
    const st = x.part.state;
    const inWindow = (st === "disputed" || st === "undecided") && x.head.timestamp < x.part.disputedAt + EVIDENCE_WINDOW;
    if (!unanswered(x.part) && !inWindow) return reply.code(409).send({ error: "evidence can be added only in the first 24 hours of a dispute", code: "too-late" });
    const b = evidenceBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (evidenceOfPart(db, x.dealId, x.partId).filter((e) => e.by === w).length >= MAX_EVIDENCE_PER_SIDE)
      return reply.code(409).send({ error: `at most ${MAX_EVIDENCE_PER_SIDE} items of evidence from one side`, code: "evidence-full" });
    let image: { mime: string; bytes: Buffer } | undefined;
    let text: string | undefined;
    if (b.data.image) {
      const img = parseImage(b.data.image);
      if (!img) return reply.code(400).send({ error: "attach a png, jpeg or webp image, at most 3 MB" });
      image = img;
    } else {
      text = b.data.text!.trim();
      if (text.length < 3 || CONTROL.test(text)) return reply.code(400).send({ error: "a note: 3 to 2000 characters, no control characters" });
    }
    const hash = (image ? receiptHashOf(image.bytes) : noteHashOf(x.dealId, x.partId, text!)) as Hex;
    if (fingerprintTaken(db, hash)) {
      // The same file already given for this part by this side: hand back its fingerprint (a retry).
      const same = evidenceOfPart(db, x.dealId, x.partId).find((e) => e.hash === hash && e.by === w);
      if (same) return { id: same.id, hash: same.hash };
      return reply.code(409).send({ error: "this file or note was already used as evidence", code: "evidence-used" });
    }
    try {
      if (await deps.chain!.evidenceUsed(hash)) return reply.code(409).send({ error: "this file or note was already used as evidence", code: "evidence-used" });
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    const r = storeEvidence(db, key, { escrowId: x.dealId, part: x.partId, by: w, image, text }, now());
    if (!r.ok) return reply.code(409).send({ error: "this file or note was already used as evidence", code: "evidence-used" });
    return reply.code(201).send({ id: r.row.id, hash: r.row.hash });
  });

  app.get("/toman/disputes/:deal/:part/evidence/:id", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    const id = String((req.params as { id: string }).id);
    const e = evidenceById(db, id);
    if (!e || e.escrowId !== x.dealId || e.part !== x.partId || e.kind !== "image") return reply.code(404).send({ error: "no such evidence" });
    // Before it is on chain an item is its sender's alone.
    if (e.by !== lc(who!)) {
      let logs: Awaited<ReturnType<DisputeChain["logs"]>> = [];
      try {
        logs = await deps.chain!.logs(x.dealId, x.ctx.escrowBlock);
      } catch {
        return reply.code(503).send({ error: "the chain could not be read; try again" });
      }
      if (!logs.some((l) => l.name === "Evidence" && Number(l.args.partId) === x.partId && lc(l.args.hash as string) === e.hash)) return reply.code(404).send({ error: "no such evidence" });
    }
    const c = evidenceContent(db, key, id);
    if (!c || c.kind !== "image") return reply.code(404).send({ error: "no such evidence" });
    reply.header("cache-control", "private, no-store").header("content-type", c.mime);
    return reply.send(c.bytes);
  });

  app.get("/toman/disputes/:deal/:part/receipt/:n", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    const n = Number((req.params as { n: string }).n);
    const r = Number.isInteger(n) ? x.ctx.receipts(x.partId)[n] : undefined;
    if (!r?.bytes || !r.mime) return reply.code(404).send({ error: "no receipt" });
    reply.header("cache-control", "private, no-store").header("content-type", r.mime);
    return reply.send(r.bytes);
  });

  app.post("/toman/disputes/:deal/:part/decision", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    const w = lc(who!);
    if (x.role !== "judge") return reply.code(403).send({ error: "only the judge whose turn it is decides" });
    if (deps.limited(w, reply)) return reply;
    if (x.part.state !== "disputed" || x.part.judgeNow !== w) return reply.code(409).send({ error: "it is not your turn to decide", code: "not-your-turn" });
    const b = decisionBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const text = b.data.text.trim();
    if (text.length < MIN_REASON || CONTROL.test(text)) return reply.code(400).send({ error: "write the reason: at least 10 characters" });
    if (b.data.toPayee > x.part.amount) return reply.code(400).send({ error: "more than the part" });
    const hash = storeReason(db, key, { escrowId: x.dealId, part: x.partId, judge: w, toPayee: b.data.toPayee, text }, now());
    return reply.code(201).send({ reasonHash: hash, toPayee: str(b.data.toPayee) });
  });

  app.post("/toman/disputes/:deal/:part/split", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    const w = lc(who!);
    if (x.role !== "payer" && x.role !== "confirmer") return reply.code(403).send({ error: "only the two sides sign a split" });
    if (deps.limited(w, reply)) return reply;
    if (x.part.state !== "disputed" && x.part.state !== "undecided") return reply.code(409).send({ error: "this part is not in a dispute", code: x.part.state });
    const b = splitBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (b.data.toPayee > x.part.amount) return reply.code(400).send({ error: "more than the part" });
    const typed = buildTomanSplitTypedData(x.dealId, BigInt(x.partId), b.data.toPayee, deps.d.chainId, deps.chain!.address as Hex);
    if (!(await verifySigned(deps.verifier, w, typed as never, b.data.signature))) return reply.code(401).send({ error: "the signature is not yours" });
    putSplitOffer(db, x.dealId, x.partId, { by: w, toPayee: b.data.toPayee, signature: b.data.signature, createdAt: now() });
    return shown(reply.code(201), w, x);
  });

  /**
   * "Not received" for a receiver whose own step cannot be paid for: their
   * sarraf's tank is empty, or the sarraf removed them. They sign it, the
   * keeper's key sends it. It can only stop a release, and a part is sent once,
   * so one signature costs the keeper one transaction at most; an account gets
   * RELAYS_PER_DAY of them and everybody together RELAYS_ALL_PER_DAY, whatever
   * their own wallets make of the signature.
   */
  const relaying = new Set<string>();
  app.post("/toman/disputes/:deal/:part/not-received", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const w = lc(who);
    if (deps.limited(w, reply)) return reply;
    const ids_ = ids.safeParse(req.params);
    if (!ids_.success) return reply.code(404).send({ error: "no such part" });
    const { deal: dealId, part: partId } = ids_.data;
    if (!deps.chain) return reply.code(503).send({ error: "toman disputes are off here" });
    const b = notReceivedBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const known = deps.known(dealId);
    if (!known && !deps.answers?.waitsFor(dealId, partId, w)) return reply.code(404).send({ error: "no such part" });
    let part: ChainPart;
    try {
      if (partId >= (await deps.chain.deal(dealId)).parts) return reply.code(404).send({ error: "no such part" });
      part = await deps.chain.part(dealId, partId);
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    if (part.confirmer !== w) return reply.code(404).send({ error: "no such part" });
    if (!unanswered(part)) return reply.code(409).send({ error: "this part is not waiting for an answer", code: part.state });
    const typed = buildTomanNotReceivedTypedData(dealId, BigInt(partId), b.data.reason, deps.d.chainId, deps.chain.address as Hex);
    if (!(await verifySigned(deps.verifier, w, typed as never, b.data.signature))) return reply.code(401).send({ error: "the signature is not yours" });
    if (!deps.relay) return reply.code(503).send({ error: "this server cannot send it for you; send it from your own account", code: "no-relay" });
    if (!known && part.amount < MIN_STRANGER_PART)
      return reply.code(422).send({ error: "this server does not send answers for such a small part; send it from your own account", code: "relay-limit" });
    const tag = `${dealId}/${partId}`;
    if (relaying.has(tag)) return reply.code(409).send({ error: "it is being sent already", code: "sending" });
    db.prepare("DELETE FROM toman_relays WHERE at <= ?").run(now() - 86_400);
    const used = db.prepare("SELECT COUNT(*) AS n, MIN(at) AS first FROM toman_relays WHERE account = ?").get(w) as { n: number; first: number };
    if (used.n >= RELAYS_PER_DAY)
      return reply.header("retry-after", String(used.first + 86_400 - now())).code(429).send({ error: "this server has sent as many answers for you as it can today; send this one from your own account", code: "relay-limit" });
    const all = db.prepare("SELECT COUNT(*) AS n, MIN(at) AS first FROM toman_relays WHERE known = ?").get(known ? 1 : 0) as { n: number; first: number };
    if (all.n >= RELAYS_ALL_PER_DAY[known ? "known" : "stranger"]) {
      console.warn(`[toman] the day's signed answers are used up (${known ? "recorded deals" : "deals the server did not record"})`);
      return reply.header("retry-after", String(all.first + 86_400 - now())).code(429).send({ error: "this server has sent as many answers as it can today; send this one from your own account", code: "relay-limit" });
    }
    // Counted before it is sent: several at once cannot pass the limit together.
    const count = db.prepare("INSERT INTO toman_relays (account, at, known) VALUES (?, ?, ?)").run(w, now(), known ? 1 : 0).lastInsertRowid;
    relaying.add(tag);
    try {
      await deps.relay(dealId, partId, b.data.reason, b.data.signature as Hex);
    } catch (e) {
      if (e instanceof NotSent) db.prepare("DELETE FROM toman_relays WHERE id = ?").run(count);
      console.log(`[toman] not-received ${tag}: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
      return reply.code(502).send({ error: "the escrow did not take it; try again", code: "not-sent" });
    } finally {
      relaying.delete(tag);
    }
    await tryRecord(dealId, partId).catch(() => {});
    await deps.syncDeal(dealId).catch(() => {});
    return reply.code(201).send({ ok: true });
  });

  // The file is built on demand (always current) and is heavy: a few per person
  // per 10 minutes, and two at a time on the whole server.
  const pdfLog = new Map<string, number[]>();
  let building = 0;
  const pdfLimited = (w: string, t: number) => {
    const recent = (pdfLog.get(w) ?? []).filter((x) => x > t - PDF_WINDOW_S);
    if (recent.length >= PDF_PER_WINDOW) return true;
    recent.push(t);
    pdfLog.set(w, recent);
    if (pdfLog.size > 10_000) pdfLog.clear();
    return false;
  };
  app.get("/toman/disputes/:deal/:part/pdf", async (req, reply) => {
    const who = deps.reader(req);
    const x = await load(req.params, who, reply);
    if (!x) return reply;
    if (x.part.disputedAt === 0) return reply.code(409).send({ error: "the evidence file starts when a dispute opens", code: "no-dispute" });
    if (building >= 2 || pdfLimited(lc(who!), Math.floor(Date.now() / 1000)))
      return reply.header("retry-after", "60").code(429).send({ error: "too many evidence files at once; try again in a minute" });
    let pdf: Buffer;
    building++;
    try {
      const logs = await deps.chain!.logs(x.dealId, x.ctx.escrowBlock);
      const file = await evidenceFile(db, key, deps, deps.chain!, x.ctx, x.dealId, x.partId, x.deal, x.part, logs, x.head.timestamp);
      pdf = await renderEvidencePdf(file);
    } catch (e) {
      console.log(`[toman] evidence file ${x.dealId}/${x.partId}: ${(e as Error).name}`);
      return reply.code(503).send({ error: "the evidence file could not be built now; try again" });
    } finally {
      building--;
    }
    reply
      .header("cache-control", "private, no-store")
      .header("content-type", "application/pdf")
      .header("content-disposition", `attachment; filename="dovizir-evidence-${x.dealId}-${x.partId + 1}.pdf"`);
    return reply.send(pdf);
  });

  return { syncAll };
}
