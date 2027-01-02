/**
 * Getting toman back to the sarraf, and the hawala a sarraf sets aside for a
 * representative to sell (flow 2): the routes.
 *
 *   GET  /toman/rep/peers                 the sarraf's other representatives a handover can go to (no addresses)
 *   POST /toman/reps/:rep/handovers       the representative sent toman to the sarraf or another representative, receipt attached
 *   GET  /toman/handovers                 handovers I sent, or have to confirm
 *   GET  /toman/handovers/:id/receipt     the receipt image, to the parties
 *   POST /toman/handovers/:id/confirm     the receiver: the toman is in my account (the debt falls once both sides sign)
 *   POST /toman/handovers/:id/not-arrived the receiver: it is not there (nothing falls)
 *   POST /toman/reps/:rep/hawala/quote    how much hawala clears an amount of toman at the mid rate
 *   POST /toman/reps/:rep/hawala          the representative's hawala transfer to the sarraf, read on chain → the debt falls
 *   GET  /toman/reps/:rep/float           hawala set aside for the representative, and how much is promised to requests
 *   POST /toman/reps/:rep/float/sync      the sarraf set hawala aside: remember which tranche
 *
 * The two ways to settle (the design's "Getting toman back to the sarraf"):
 *   - send toman, with the receipt: "handover-sent" in the sender's ledger at once
 *     (it uses that account's bank limits), "handover-confirmed" when the receiver
 *     says it arrived; another representative who receives it also gets a
 *     "receive" in its own ledger (it now holds that toman for the sarraf);
 *   - buy the toman with hawala at the mid rate: no bank transfer, so no bank
 *     limit. The server reads the hawala transfer on chain; that is the
 *     sarraf's side, so the representative's own signature makes it count.
 * Neither earns the 0.1% commission.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { encodeAbiParameters } from "viem";
import type { Hex } from "@dovizir/sdk";
import type { DB } from "./db.js";
import { consumeOnce, iouSentTxKey, wasUsed } from "./auth.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import { getIndicativeRate, rialRateToToman } from "./ramp-store.js";
import { loadTomanSettings, midRate, usdtForTomanAtMid } from "./toman-settings.js";
import {
  accountsOf,
  appendEntries,
  EntryRefused,
  figuresOf,
  getRep,
  LedgerTampered,
  MAX_PENDING_PROPOSALS,
  NAME_RE_BAD,
  repsOf,
  type Deployment,
  type Entry,
  type Rep,
} from "./toman-store.js";
import type { EscrowChain } from "./toman-escrow-chain.js";
import { codeHashOf, normalizeCode, parseImage, receiptHashOf, repCode, repOfCode } from "./toman-sales.js";
import { evidenceBarred, stepAside } from "./toman-evidence-use.js";
import { floatPromised, floatTranches, rememberFloatTranche } from "./toman-purchases.js";

export interface TomanSettleDeps {
  db: DB;
  d: Deployment;
  key: DataKey | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  sarrafName: (sarraf: string) => string | null;
  handleOf: (account: string) => string | null;
  escrow: EscrowChain | null;
  /** Whether hawala of this issuer (a tranche id's address) is hawala the sarraf takes: a certified sarraf's. */
  isSarraf: (account: string) => boolean;
  now: () => number;
  limited: (who: string, reply: FastifyReply) => boolean;
  entryView: (e: Entry, sarraf: boolean) => unknown;
}

export type HandoverState = "sent" | "confirmed" | "not-arrived";

export function initHandoverSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_handovers (
      id           TEXT PRIMARY KEY,
      from_rep     TEXT NOT NULL,
      sarraf       TEXT NOT NULL,
      to_rep       TEXT,                -- NULL: to the sarraf
      amount       TEXT NOT NULL,
      account      TEXT NOT NULL,       -- the sender's account the toman left from
      method       TEXT NOT NULL,
      state        TEXT NOT NULL,
      to_account   TEXT,
      mime         TEXT NOT NULL,
      image_blob   TEXT NOT NULL,       -- AES-GCM base64; AAD "hreceipt|<id>"
      receipt_hash TEXT NOT NULL UNIQUE,
      code_hash    TEXT NOT NULL UNIQUE,
      code_label   TEXT NOT NULL,
      code_blob    TEXT NOT NULL,       -- AES-GCM; AAD "hcode|<id>"
      created_at   INTEGER NOT NULL,
      answered_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS toman_handovers_by_from ON toman_handovers (from_rep, created_at);
    CREATE INDEX IF NOT EXISTS toman_handovers_by_sarraf ON toman_handovers (sarraf, created_at);
    CREATE INDEX IF NOT EXISTS toman_handovers_by_to ON toman_handovers (to_rep, created_at);
  `);
}

type Row = Record<string, unknown>;
interface Handover {
  id: string;
  fromRep: string;
  sarraf: string;
  toRep: string | null;
  amount: bigint;
  account: string;
  method: string;
  state: HandoverState;
  toAccount: string | null;
  codeLabel: string;
  createdAt: number;
  answeredAt: number | null;
}
const rowToHandover = (x: Row): Handover => ({
  id: x.id as string,
  fromRep: x.from_rep as string,
  sarraf: x.sarraf as string,
  toRep: (x.to_rep as string | null) ?? null,
  amount: BigInt(x.amount as string),
  account: x.account as string,
  method: x.method as string,
  state: x.state as HandoverState,
  toAccount: (x.to_account as string | null) ?? null,
  codeLabel: x.code_label as string,
  createdAt: x.created_at as number,
  answeredAt: (x.answered_at as number | null) ?? null,
});

/** Handover receipts are deleted `receiptMonths` after the handover was answered. */
export function purgeHandoverReceipts(db: DB, months: number, now: number, avgMonth: number): number {
  return db
    .prepare("UPDATE toman_handovers SET image_blob = '', code_blob = '' WHERE image_blob <> '' AND answered_at IS NOT NULL AND answered_at <= ?")
    .run(now - months * avgMonth).changes;
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const toman = z.string().regex(/^\d{1,16}$/, "whole toman, digits only").transform(BigInt);
const label = z
  .string()
  .min(1)
  .max(30)
  .refine((s) => !NAME_RE_BAD.test(s), "label has control characters");
const handoverBody = z
  .object({
    amount: toman,
    account: z.string().min(1).max(64),
    method: z.enum(["card", "pol", "paya", "satna"]),
    to: z.union([z.literal("sarraf"), z.object({ rep: z.string().min(8).max(40) }).strict()]),
    image: z.string().max(4_300_000),
    code: z.string().min(1).max(60),
    codeLabel: label,
  })
  .strict();
const confirmBody = z.object({ account: z.string().min(1).max(64).optional() }).strict();
const quoteBody = z.object({ amount: toman }).strict();
const hawalaBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), quote: z.string().min(8).max(64) }).strict();
/** A hawala quote holds its mid rate this long; the transfer must land after the quote and be claimed before it ends. */
const QUOTE_SECONDS = 15 * 60;
const syncBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).strict();

const str = (x: bigint) => x.toString();

/** The sarraf's buy and sell rates (toman), for the mid rate; null without a published rate. */
function ratesOf(db: DB, sarraf: string): { buy: bigint; sell: bigint } | null {
  const r = getIndicativeRate(db, sarraf, "IRR");
  if (!r) return null;
  const buy = rialRateToToman(r.buyRate);
  const sell = rialRateToToman(r.sellRate);
  return buy > 0n && sell > 0n ? { buy, sell } : null;
}

export function registerTomanSettleRoutes(app: FastifyInstance, deps: TomanSettleDeps) {
  const { db, d, key, now } = deps;
  initHandoverSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_hawala_quotes (
      id         TEXT PRIMARY KEY,
      rep        TEXT NOT NULL,
      sarraf     TEXT NOT NULL,
      toman      TEXT NOT NULL,
      usdt       TEXT NOT NULL,
      rate       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_tx    TEXT
    );
  `);
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };
  const sarrafLabel = (sarraf: string) => ({ name: deps.sarrafName(sarraf), handle: deps.handleOf(sarraf) });
  const getHandover = (id: string) => {
    const x = db.prepare("SELECT * FROM toman_handovers WHERE id = ?").get(id) as Row | undefined;
    return x && rowToHandover(x);
  };

  /** The representative or its sarraf; anyone else 403. */
  const side = (who: string | null, repParam: string): { r: Rep; as: "representative" | "sarraf" } | { code: number; error: string } => {
    if (!who) return { code: 401, error: unauth.error };
    const p = address.safeParse(repParam);
    if (!p.success) return { code: 400, error: "bad address" };
    const r = getRep(db, p.data);
    if (!r) return { code: 404, error: "not a representative" };
    if (who === r.rep) return { r, as: "representative" };
    if (who === r.sarraf) return { r, as: "sarraf" };
    return { code: 403, error: "only the representative and its sarraf" };
  };

  const held = (r: Rep): bigint | null => {
    try {
      return figuresOf(db, r.rep, loadTomanSettings(db), d, now())!.held;
    } catch (e) {
      if (e instanceof LedgerTampered) return null;
      throw e;
    }
  };

  // ------------------------------------------------------------------ handovers

  app.get("/toman/rep/peers", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const r = getRep(db, who);
    if (!r) return reply.code(404).send({ error: "not a representative" });
    return {
      peers: repsOf(db, r.sarraf)
        .filter((x) => x.rep !== r.rep && !x.paused)
        .map((x) => ({ code: repCode(db, x.rep, now()), handle: deps.handleOf(x.rep), kind: x.kind })),
    };
  });

  app.post("/toman/reps/:rep/handovers", async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (s.as !== "representative") return reply.code(403).send({ error: "the representative records what it sent" });
    if (deps.limited(who!, reply)) return reply;
    if (!key) return reply.code(503).send({ error: "toman receipts are off here" });
    const b = handoverBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const q = b.data;
    const acct = accountsOf(db, s.r.rep).find((a) => a.id === q.account);
    if (!acct?.pays) return reply.code(400).send({ error: "name one of your paying accounts", code: "not-a-paying-account" });
    let toRep: string | null = null;
    if (q.to !== "sarraf") {
      const peer = repOfCode(db, q.to.rep);
      const pr = peer ? getRep(db, peer) : undefined;
      if (!pr || pr.sarraf !== s.r.sarraf || pr.rep === s.r.rep || pr.paused) return reply.code(404).send({ error: "no such representative of your sarraf", code: "no-such-representative" });
      toRep = pr.rep;
    }
    const h = held(s.r);
    if (h === null) return reply.code(409).send({ error: "your records do not verify" });
    if (q.amount <= 0n || q.amount > h) return reply.code(409).send({ error: "more than you hold for the sarraf", code: "above-held" });
    const img = parseImage(q.image);
    if (!img) return reply.code(400).send({ error: "attach the receipt as a png, jpeg or webp image, at most 3 MB" });
    const code = normalizeCode(q.code);
    if (!/^[0-9A-Z]{3,40}$/.test(code)) return reply.code(400).send({ error: "the tracking number: 3 to 40 digits or letters" });
    const receiptHash = receiptHashOf(img.bytes);
    const codeHash = codeHashOf(key, code);
    const id = randomUUID();
    const t = now();
    try {
      const out = db.transaction(() => {
        if ([receiptHash, codeHash].some((h) => evidenceBarred(db, h, { handover: true }, s.r.rep))) return null;
        stepAside(db, "toman_handovers", [receiptHash, codeHash], null);
        db.prepare(
          `INSERT INTO toman_handovers (id, from_rep, sarraf, to_rep, amount, account, method, state, mime, image_blob, receipt_hash, code_hash, code_label, code_blob, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, s.r.rep, s.r.sarraf, toRep, str(q.amount), q.account, q.method, img.mime, seal(key, img.bytes.toString("base64"), `hreceipt|${id}`), receiptHash, codeHash, q.codeLabel, seal(key, code, `hcode|${id}`), t);
        return appendEntries(db, d, s.r.rep, who!, [{ kind: "handover-sent", amount: q.amount, account: q.account, method: q.method, ref: `handover:${id}` }], t, { maxPending: MAX_PENDING_PROPOSALS });
      })();
      if (!out) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
      return reply.code(201).send({ handover: handoverView(getHandover(id)!, "sender"), entries: out.map((e) => deps.entryView(e, false)) });
    } catch (e) {
      if (e instanceof EntryRefused) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });

  type HRole = "sender" | "receiver" | "sarraf";
  const hroleOf = (h: Handover, who: string): HRole | null =>
    who === h.fromRep ? "sender" : h.toRep ? (who === h.toRep ? "receiver" : who === h.sarraf ? "sarraf" : null) : who === h.sarraf ? "receiver" : null;

  const handoverView = (h: Handover, role: HRole) => {
    const acct = accountsOf(db, h.fromRep, true).find((a) => a.id === h.account);
    const codeRow = db.prepare("SELECT code_blob FROM toman_handovers WHERE id = ?").get(h.id) as { code_blob: string };
    return {
      id: h.id,
      role,
      state: h.state,
      amount: str(h.amount),
      method: h.method,
      createdAt: h.createdAt,
      answeredAt: h.answeredAt,
      from: { handle: deps.handleOf(h.fromRep), kind: getRep(db, h.fromRep)?.kind ?? "shop", bank: acct?.bank ?? null },
      to: h.toRep ? { kind: "representative" as const, handle: deps.handleOf(h.toRep) } : { kind: "sarraf" as const, sarraf: sarrafLabel(h.sarraf) },
      receipt: { codeLabel: h.codeLabel, code: codeRow.code_blob ? (open(key, codeRow.code_blob, `hcode|${h.id}`) ?? "") : "", hasImage: true },
      ...(role === "sarraf" || (role === "receiver" && !h.toRep) ? { fromAddress: h.fromRep } : {}),
    };
  };

  app.get("/toman/handovers", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const rows = db
      .prepare("SELECT * FROM toman_handovers WHERE from_rep = ? OR to_rep = ? OR sarraf = ? ORDER BY created_at DESC LIMIT 100")
      .all(who, who, who) as Row[];
    return { handovers: rows.map(rowToHandover).map((h) => handoverView(h, hroleOf(h, who)!)).filter((x) => x.role) };
  });

  app.get("/toman/handovers/:id/receipt", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const h = getHandover((req.params as { id: string }).id);
    if (!h || !hroleOf(h, who)) return reply.code(404).send({ error: "no receipt" });
    const x = db.prepare("SELECT mime, image_blob FROM toman_handovers WHERE id = ?").get(h.id) as { mime: string; image_blob: string };
    const b64 = x.image_blob ? open(key, x.image_blob, `hreceipt|${h.id}`) : null;
    if (b64 === null) return reply.code(404).send({ error: "no receipt" });
    reply.header("cache-control", "private, no-store").header("content-type", x.mime);
    return reply.send(Buffer.from(b64, "base64"));
  });

  app.post("/toman/handovers/:id/confirm", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (deps.limited(who, reply)) return reply;
    const h = getHandover((req.params as { id: string }).id);
    const role = h ? hroleOf(h, who) : null;
    if (!h || !role) return reply.code(404).send({ error: "no such handover" });
    if (role !== "receiver") return reply.code(403).send({ error: "the one who received the toman confirms it" });
    if (h.state === "confirmed") return reply.code(409).send({ error: "already confirmed", code: "confirmed" });
    const b = confirmBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (h.toRep && !accountsOf(db, h.toRep).some((a) => a.id === b.data.account && a.receives))
      return reply.code(400).send({ error: "name your account the toman arrived in", code: "not-a-receiving-account" });
    const t = now();
    try {
      const out = db.transaction(() => {
        const fresh = getHandover(h.id)!;
        if (fresh.state === "confirmed") return null;
        db.prepare("UPDATE toman_handovers SET state = 'confirmed', to_account = ?, answered_at = ? WHERE id = ?").run(b.data.account ?? null, t, h.id);
        const ref = `handover:${h.id}`;
        const sender = appendEntries(db, d, h.fromRep, who, [{ kind: "handover-confirmed", amount: h.amount, ref }], t);
        // Another representative now holds that toman for the sarraf (no commission: settling earns nothing).
        const receiver = h.toRep ? appendEntries(db, d, h.toRep, who, [{ kind: "receive", amount: h.amount, account: b.data.account!, method: h.method, ref }], t) : [];
        return { sender, receiver };
      })();
      if (!out) return reply.code(409).send({ error: "already confirmed", code: "confirmed" });
      return {
        handover: handoverView(getHandover(h.id)!, role),
        entries: out.sender.map((e) => deps.entryView(e, !h.toRep)),
        ...(out.receiver.length ? { ownEntries: out.receiver.map((e) => deps.entryView(e, false)) } : {}),
      };
    } catch (e) {
      if (e instanceof EntryRefused) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });

  app.post("/toman/handovers/:id/not-arrived", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const h = getHandover((req.params as { id: string }).id);
    const role = h ? hroleOf(h, who) : null;
    if (!h || !role) return reply.code(404).send({ error: "no such handover" });
    if (role !== "receiver") return reply.code(403).send({ error: "the receiver says it has not arrived" });
    if (h.state !== "sent") return reply.code(409).send({ error: "already answered", code: h.state });
    db.prepare("UPDATE toman_handovers SET state = 'not-arrived', answered_at = ? WHERE id = ?").run(now(), h.id);
    return { handover: handoverView(getHandover(h.id)!, role) };
  });

  // ------------------------------------------------------------------ buying toman with hawala

  app.post("/toman/reps/:rep/hawala/quote", async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (s.as !== "representative") return reply.code(403).send({ error: "the representative buys toman with hawala" });
    const b = quoteBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const rates = ratesOf(db, s.r.sarraf);
    if (!rates) return reply.code(409).send({ error: "the sarraf has no published rate to take the mid rate from", code: "no-rate" });
    const h = held(s.r);
    if (h === null) return reply.code(409).send({ error: "your records do not verify" });
    if (b.data.amount <= 0n || b.data.amount > h) return reply.code(409).send({ error: "more than you hold for the sarraf", code: "above-held", held: str(h) });
    const usdt = usdtForTomanAtMid(b.data.amount, rates.buy, rates.sell);
    const mid = midRate(rates.buy, rates.sell);
    const quote = randomUUID();
    db.prepare("INSERT INTO toman_hawala_quotes (id, rep, sarraf, toman, usdt, rate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      quote, s.r.rep, s.r.sarraf, str(b.data.amount), str(usdt), str(mid.rate), now(),
    );
    return {
      quote,
      validUntil: now() + QUOTE_SECONDS,
      amount: str(b.data.amount),
      usdt: str(usdt),
      rate: str(mid.rate),
      buyRate: str(rates.buy),
      sellRate: str(rates.sell),
      sarraf: sarrafLabel(s.r.sarraf),
      // For the representative's own app (the hawala transfer's recipient); the screens never show it.
      payTo: encodeAbiParameters([{ type: "address" }], [s.r.sarraf as Hex]),
    };
  });

  app.post("/toman/reps/:rep/hawala", async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (s.as !== "representative") return reply.code(403).send({ error: "the representative buys toman with hawala" });
    if (deps.limited(who!, reply)) return reply;
    if (!deps.escrow) return reply.code(503).send({ error: "the chain is not readable here" });
    const b = hawalaBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const tx = b.data.txHash.toLowerCase();
    if (db.prepare("SELECT 1 FROM toman_hawala_payments WHERE tx_hash = ?").get(tx) || wasUsed(db, iouSentTxKey(tx)))
      return reply.code(409).send({
        error: "this transfer is recorded already",
        code: "recorded",
        // Recorded for this representative: the first answer was lost on the way, and there is nothing left to report.
        reported: !!db.prepare("SELECT 1 FROM toman_hawala_payments WHERE tx_hash = ? AND rep = ?").get(tx, s.r.rep),
      });
    const q = db.prepare("SELECT * FROM toman_hawala_quotes WHERE id = ? AND rep = ?").get(b.data.quote, s.r.rep) as
      | { id: string; sarraf: string; toman: string; usdt: string; rate: string; created_at: number; used_tx: string | null }
      | undefined;
    if (!q || q.sarraf !== s.r.sarraf) return reply.code(404).send({ error: "no such quote", code: "no-quote" });
    if (q.used_tx) return reply.code(409).send({ error: "this quote was used already", code: "recorded" });
    const t0 = now();
    let sent: Awaited<ReturnType<EscrowChain["hawalaSent"]>>;
    try {
      sent = await deps.escrow.hawalaSent(tx as Hex, s.r.rep, s.r.sarraf);
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    if (!sent || sent.amount <= 0n) return reply.code(409).send({ error: "that transaction sent no hawala from you to your sarraf", code: "no-hawala" });
    // Sent after the quote (by the chain's own clock: how long ago it landed against how long ago the quote was made).
    if (sent.headTime - sent.blockTime > t0 - q.created_at + 120)
      return reply.code(409).send({ error: "that transfer is older than the quote", code: "no-hawala" });
    // The 15 minutes are for sending it. Hawala that left in time counts, however late the report comes.
    if (t0 - (sent.headTime - sent.blockTime) > q.created_at + QUOTE_SECONDS)
      return reply.code(409).send({ error: "the quote ended: ask for a new one", code: "quote-ended" });
    // Only hawala the sarraf takes: its own, or a certified sarraf's.
    const issuer = (id: bigint) => `0x${id.toString(16).padStart(40, "0")}`;
    const taken = sent.byTranche.filter((x) => issuer(x.trancheId) === s.r.sarraf || deps.isSarraf(issuer(x.trancheId))).reduce((a, x) => a + x.amount, 0n);
    if (taken <= 0n) return reply.code(409).send({ error: "your sarraf does not take that hawala", code: "no-hawala" });
    // At the quote's rate: all of the quote's toman once its hawala arrived, else in proportion (rounded down).
    const qUsdt = BigInt(q.usdt);
    const qToman = BigInt(q.toman);
    const cleared = taken >= qUsdt ? qToman : (taken * qToman) / qUsdt;
    if (cleared <= 0n) return reply.code(409).send({ error: "too little hawala", code: "no-hawala" });
    const t = now();
    try {
      const out = db.transaction(() => {
        if (db.prepare("SELECT 1 FROM toman_hawala_payments WHERE tx_hash = ?").get(tx)) return null;
        if (!consumeOnce(db, iouSentTxKey(tx), 4_102_444_800 /* 2100-01-01 */, t)) return null;
        if (db.prepare("UPDATE toman_hawala_quotes SET used_tx = ? WHERE id = ? AND used_tx IS NULL").run(tx, q.id).changes !== 1) return null;
        db.prepare("INSERT INTO toman_hawala_payments (tx_hash, rep, sarraf, usdt, toman, rate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          tx,
          s.r.rep,
          s.r.sarraf,
          str(taken),
          str(cleared),
          q.rate,
          t,
        );
        return appendEntries(db, d, s.r.rep, who!, [{ kind: "buy-with-hawala", amount: cleared, usdt: taken, rate: BigInt(q.rate), ref: `hawala:${tx}` }], t);
      })();
      if (!out) return reply.code(409).send({ error: "this transfer is recorded already", code: "recorded" });
      return reply.code(201).send({ toman: str(cleared), usdt: str(taken), rate: q.rate, entries: out.map((e) => deps.entryView(e, false)) });
    } catch (e) {
      if (e instanceof EntryRefused) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });

  app.get("/toman/reps/:rep/float", async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (!deps.escrow) return reply.code(503).send({ error: "the toman escrow is not deployed here" });
    const t = now();
    try {
      const tranches = [];
      for (const tr of floatTranches(db, s.r.sarraf, s.r.rep)) {
        const amount = await deps.escrow.floatOf(s.r.sarraf, s.r.rep, tr);
        tranches.push({ trancheId: tr, amount, promised: floatPromised(db, s.r.rep, tr, t) });
      }
      const total = tranches.reduce((a, x) => a + x.amount, 0n);
      const promised = tranches.reduce((a, x) => a + x.promised, 0n);
      return {
        usdt: str(total),
        promised: str(promised),
        // Tranche ids are sarraf addresses: the sarraf's desk only.
        ...(s.as === "sarraf" ? { tranches: tranches.map((x) => ({ trancheId: str(x.trancheId), usdt: str(x.amount), promised: str(x.promised) })) } : {}),
      };
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
  });

  app.post("/toman/reps/:rep/float/sync", async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (s.as !== "sarraf") return reply.code(403).send({ error: "the sarraf sets hawala aside" });
    if (!deps.escrow) return reply.code(503).send({ error: "the toman escrow is not deployed here" });
    const b = syncBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    try {
      const sets = await deps.escrow.floatSetIn(b.data.txHash as Hex);
      const mine = sets.filter((x) => x.sarraf === s.r.sarraf && x.rep === s.r.rep);
      for (const x of mine) rememberFloatTranche(db, x.sarraf, x.rep, x.trancheId);
      return { ok: true, tranches: mine.length };
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
  });
}
