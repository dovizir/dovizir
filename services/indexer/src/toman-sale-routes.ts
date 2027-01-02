/**
 * Flow 1, a customer sells hawala at a representative (the QR sale): the deal
 * routes. toman-sales.ts keeps the records, toman-store.ts the rules shared
 * with the other flows (the one deal check, the decision table, reservations,
 * the ledger), toman-escrow-chain.ts reads the escrow.
 *
 *   GET  /toman/rep/code             the representative's printed-QR code (opaque)
 *   GET  /toman/sale/terms           rate, most, names before the customer confirms
 *   POST /toman/sales                the request after the scan: the decision table
 *   GET  /toman/sales                every sale I am a party to
 *   GET  /toman/sales/:id            one sale, as my side sees it
 *   POST /toman/sales/:id/answer     the representative accepts or rejects (5 minutes)
 *   POST /toman/sales/:id/sync       re-read the escrow (and link the customer's funding)
 *   GET  /toman/sales/:id/card       the card: only the paying representative and the sarraf
 *   POST /toman/sales/:id/receipt    receipt image + tracking code → the hashes for markSent
 *   GET  /toman/sales/:id/receipt    the receipt image, to the parties
 *
 * Who decides what moved: the escrow. A sale is linked to its escrow deal only
 * from the funding transaction's own events, checked against what the sale
 * expects (owner, sarraf, amount, parts); after that only the escrow's part
 * states move it. Members and shops never see an address or a transaction:
 * people are shown by @handle or checked name, a sarraf by its listed name.
 * The one exception is `fund`, the call the customer's own app sends (the
 * escrow and the encoded parts), which the screens never show.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { TOMAN_KIND_SALE, tomanDealData, type Hex } from "@dovizir/sdk";
import type { DB } from "./db.js";
import { orderByEscrowId } from "./toman-orders.js";
import type { DataKey } from "./toman-crypto.js";
import { getIndicativeRate, rialRateToToman } from "./ramp-store.js";
import { loadTomanSettings, type TomanSettings } from "./toman-settings.js";
import {
  accountsOf,
  autoAcceptLeft,
  checkedName,
  checkTomanDeal,
  customerUsed7d,
  dealCard,
  figuresOf,
  getRep,
  LedgerTampered,
  luhnOk,
  NAME_RE_BAD,
  nameTerms,
  openDeal,
  reserve,
  saleDecision,
  noteUnconfirmed,
  setDealStatus,
  shebaOk,
  type Deployment,
  type Figures,
  type Rep,
} from "./toman-store.js";
import type { EscrowChain, FundedDeal, OnLinked, PartNow } from "./toman-escrow-chain.js";
import { fundedInTime, type ScanFlow } from "./toman-scan.js";
import { soonest, type TomanAnswers } from "./toman-answers.js";
import {
  codeFromScan,
  completeSale,
  endWithoutPayment,
  extendReservation,
  FUND_WINDOW_S,
  getSale,
  insertSale,
  linkedOpenSales,
  parseImage,
  receiptCode,
  receiptImage,
  receiptOf,
  repCode,
  repOfCode,
  saleByEscrowId,
  hasUnfundedSale,
  unfundedSales,
  salesOf,
  splitHawala,
  storeReceipt,
  receiptHashOf,
  codeHashOf,
  normalizeCode,
  tomanForUsdt,
  updateSale,
  usdtForToman,
  type Sale,
  type SaleMethod,
  type SalePart,
} from "./toman-sales.js";

export interface TomanSaleDeps {
  db: DB;
  d: Deployment;
  key: DataKey | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  homeOf: (account: string) => string | undefined;
  isSarraf: (account: string) => boolean;
  isCertified: (sarraf: string) => boolean;
  sarrafName: (sarraf: string) => string | null;
  handleOf: (account: string) => string | null;
  /** The escrow on chain; null = not deployed here (sales are refused, fail closed). */
  escrow: EscrowChain | null;
  now: () => number;
  limited: (who: string, reply: FastifyReply) => boolean;
  answers?: TomanAnswers;
  onLinked?: OnLinked;
  /** A request that lapsed at this moment may still turn out to be funded (toman-scan.ts). */
  searching?: (until: number | null, owner: string, amount: bigint) => boolean;
}

const ZERO = "0x0000000000000000000000000000000000000000";
/** A linked sale's toman stays reserved while it is on its way, disputed or not; released when it ends. */
const RESERVE_ON_THE_WAY_S = 30 * 86_400;
/** How long after the time to confirm a funding is still paid: the escrow's own 15 minutes, in which one made in time has to be paid. */
const LATE_LINK_S = 15 * 60;
/** How long the escrow locks a sale (TomanEscrow: finish 0 = 15 minutes). */
const SALE_LOCK_S = 15 * 60;
const usdtStr = z.string().regex(/^\d{1,15}$/, "USDT base units, digits only").transform(BigInt);
const holder = z
  .string()
  .max(100)
  .refine((s) => s.trim().length > 0 && s === s.trim(), "cardholder name: 1..100 characters, trimmed")
  .refine((s) => !NAME_RE_BAD.test(s), "cardholder name has control characters");
const saleBody = z
  .object({
    rep: z.string().max(400),
    usdt: usdtStr,
    method: z.enum(["card", "pol"]),
    card: z
      .object({ card: z.string().regex(/^\d{16}$/).optional(), sheba: z.string().regex(/^IR\d{24}$/).optional(), holder })
      .strict(),
  })
  .strict();
const answerBody = z.object({ accept: z.boolean() }).strict();
const syncBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() }).strict();
const receiptBody = z
  .object({
    image: z.string().max(4_300_000),
    code: z.string().min(1).max(60),
    codeLabel: z
      .string()
      .min(1)
      .max(30)
      .refine((s) => !NAME_RE_BAD.test(s), "label has control characters"),
  })
  .strict();

type Role = "customer" | "representative" | "sarraf";
const str = (x: bigint) => x.toString();
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** The sarraf's published buy rate (what it pays per USDT), toman; null if none. */
export function buyRateToman(db: DB, sarraf: string): bigint | null {
  const r = getIndicativeRate(db, sarraf, "IRR");
  if (!r) return null;
  const v = rialRateToToman(r.buyRate);
  return v > 0n ? v : null;
}

/** The most one payment by `method` may carry: the Central Bank's limit (a setting), lowered by the representative's own. */
export function methodLimit(settings: TomanSettings, method: SaleMethod, r?: Rep): bigint {
  const m = settings.bankLimits.methods[method];
  let lim = m.perTransfer ?? m.perDay ?? 0n;
  if (m.perDay !== null && m.perDay < lim) lim = m.perDay;
  const o = r?.limits.methods?.[method];
  if (o?.perTransfer !== undefined && o.perTransfer < lim) lim = o.perTransfer;
  if (o?.perDay !== undefined && o.perDay < lim) lim = o.perDay;
  return lim;
}

/** The per-day limit of one account for `method` (the setting, lowered by the representative's own); null = none. */
export function methodDayLimit(settings: TomanSettings, method: SaleMethod, r?: Rep): bigint | null {
  let lim = settings.bankLimits.methods[method].perDay;
  const o = r?.limits.methods?.[method]?.perDay;
  if (o !== undefined && (lim === null || o < lim)) lim = o;
  return lim;
}

/** One payment from an account: the method's limit, the account's (and its bank pool's) room today, and what
 * it may still send TODAY by this method (کارت به کارت is 15 million a day per card). */
function accountCanSend(settings: TomanSettings, r: Rep, f: Figures, method: SaleMethod, account: string): bigint {
  const fa = f.accounts.find((x) => x.id === account);
  let can = min(fa?.canSendToday ?? 0n, methodLimit(settings, method, r));
  const dayLim = methodDayLimit(settings, method, r);
  if (dayLim !== null) can = min(can, dayLim - (fa?.sentTodayBy[method] ?? 0n));
  return can < 0n ? 0n : can;
}

export function registerTomanSaleRoutes(app: FastifyInstance, deps: TomanSaleDeps) {
  const { db, d, key, now } = deps;
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };
  const sarrafLabel = (sarraf: string) => ({ name: deps.sarrafName(sarraf), handle: deps.handleOf(sarraf) });

  const roleOf = (s: Sale, who: string): Role | null =>
    who === s.customer ? "customer" : who === s.rep ? "representative" : who === s.sarraf ? "sarraf" : null;

  /** Deadlines nobody acted on: the request ends, nothing is locked. */
  const lapse = (s: Sale): Sale => {
    const t = now();
    if (s.state === "asking" && s.answerBy !== null && t > s.answerBy) endWithoutPayment(db, s, "expired", t);
    else if (s.state === "accepted" && s.escrowId === null && s.fundBy !== null && t > s.fundBy) endWithoutPayment(db, s, "expired", t);
    else return s;
    return getSale(db, s.id)!;
  };

  const expectedParts = (s: Sale): { amount: bigint; toRep: boolean }[] => [
    ...(s.toSarrafUsdt > 0n ? [{ amount: s.toSarrafUsdt, toRep: false }] : []),
    ...(s.toRepUsdt > 0n ? [{ amount: s.toRepUsdt, toRep: true }] : []),
  ];

  const fundData = (s: Sale): Hex =>
    tomanDealData(
      TOMAN_KIND_SALE,
      s.sarraf as Hex,
      0n,
      expectedParts(s).map((p) => ({ amount: p.amount, who: s.rep as Hex, payee: (p.toRep ? s.rep : s.sarraf) as Hex })),
    );

  const view = (s: Sale, role: Role) => {
    const r = getRep(db, s.rep);
    const rc = receiptOf(db, s.id);
    const open = s.parts.map((p) => (s.escrowId === null || s.state === "done" ? null : (deps.answers?.open(s.escrowId, p.id) ?? null)));
    const base = {
      id: s.id,
      role,
      state: s.state,
      method: s.method,
      usdt: str(s.usdt),
      toman: str(s.toman),
      rate: str(s.rate),
      fromOwnToman: str(s.ownToman),
      toSarrafUsdt: str(s.toSarrafUsdt),
      toRepUsdt: str(s.toRepUsdt),
      createdAt: s.createdAt,
      answerBy: s.state === "asking" ? s.answerBy : null,
      fundBy: s.state === "accepted" ? s.fundBy : null,
      payBy: s.payBy,
      sentAt: s.sentAt,
      doneAt: s.doneAt,
      sarraf: sarrafLabel(s.sarraf),
      representative: { handle: deps.handleOf(s.rep), kind: r?.kind ?? "shop" },
      receipt: rc ? { codeLabel: rc.codeLabel, code: receiptCode(db, key, s.id) ?? "", hasImage: true } : null,
      escrow:
        s.escrowId === null
          ? null
          : { dealId: str(s.escrowId), parts: s.parts.map((p, i) => ({ id: p.id, usdt: str(p.usdt), toRep: p.toRep, state: p.state ?? "waiting", ...(open[i]?.counted ? { counted: true } : {}) })) },
      silence: soonest(open),
      ...(s.state === "expired" && s.escrowId === null && s.answerBy === null && deps.searching?.(s.fundBy, s.customer, s.usdt) ? { searching: true } : {}),
    };
    if (role === "customer") {
      const fund =
        s.state === "accepted" && deps.escrow && (s.fundBy ?? 0) >= now() ? { escrow: deps.escrow.address, data: fundData(s), usdt: str(s.usdt) } : undefined;
      return { ...base, ...(fund ? { fund } : {}) };
    }
    // The other side sees the customer's checked name, who checked it and when.
    const n = checkedName(db, key, s.customer, deps.homeOf(s.customer));
    return {
      ...base,
      customer: {
        handle: deps.handleOf(s.customer),
        checkedName: n && { name: n.name, by: sarrafLabel(n.sarraf), method: n.method, checkedAt: n.checkedAt },
      },
    };
  };

  /** A sale `who` is a party to, deadlines applied; else a 404 reply. */
  const party = (id: string, who: string | null, reply: FastifyReply): { s: Sale; role: Role } | null => {
    if (!who) {
      reply.code(401).send(unauth);
      return null;
    }
    const s0 = getSale(db, id);
    const role = s0 ? roleOf(s0, who) : null;
    if (!s0 || !role) {
      reply.code(404).send({ error: "no such sale" });
      return null;
    }
    return { s: lapse(s0), role };
  };

  // ------------------------------------------------------------------ the escrow

  /** The lapse released the customer's 7 days and the toman to others, and the rate may have fallen: may a lapsed sale still be paid? */
  const stillFits = (s: Sale, t: number): boolean => {
    const r = getRep(db, s.rep);
    if (!r || !r.open || s.fundBy === null || t > s.fundBy + LATE_LINK_S) return false;
    if ((buyRateToman(db, s.sarraf) ?? 0n) < s.rate) return false;
    const settings = loadTomanSettings(db);
    const check = checkTomanDeal(
      db,
      { key, settings, homeOf: deps.homeOf, isCertified: deps.isCertified, now: t },
      { customer: s.customer, sarraf: s.sarraf, rep: s.rep, usdt: s.usdt, direction: "customer-sells" },
    );
    if (!check.ok) return false;
    try {
      const f = figuresOf(db, s.rep, settings, d, t)!;
      return s.sarrafToman <= f.readyToPay && s.toman <= accountCanSend(settings, r, f, s.method, s.account);
    } catch (e) {
      if (e instanceof LedgerTampered) return false;
      throw e;
    }
  };

  /** Is this escrow deal what the sale's own funding call opens? */
  const opens = (s: Sale, x: FundedDeal): boolean => {
    const want = expectedParts(s);
    return (
      x.owner === s.customer &&
      x.customer === s.customer &&
      x.sarraf === s.sarraf &&
      !x.customerPays &&
      x.floatRep === ZERO &&
      x.amount === s.usdt &&
      x.parts.length === want.length &&
      x.parts.every((p, i) => p.who === s.rep && p.amount === want[i]!.amount && p.toWho === want[i]!.toRep)
    );
  };

  /** Link the customer's funding transaction to the sale, from its own events. */
  async function link(s: Sale, txHash: Hex): Promise<string | null> {
    if (!deps.escrow) return "the toman escrow is not deployed here";
    const hit = (await deps.escrow.fundedIn(txHash)).find((x) => opens(s, x));
    return hit ? attach(s, hit, false) : "that transaction did not open this sale in the escrow";
  }

  function attach(s: Sale, hit: FundedDeal, giveBack: boolean): string | null {
    // Re-read: the sale may have moved meanwhile.
    const fresh = getSale(db, s.id)!;
    if (fresh.escrowId !== null) return fresh.escrowId === hit.dealId ? null : "this sale is already linked";
    // Late confirmation is for a sale the representative did accept: one that lapsed while still
    // asking (answerBy kept) was never agreed to, and must not land on the shop as a payment to make.
    if (fresh.state === "expired" && fresh.answerBy !== null) return "the representative never accepted this sale";
    if (fresh.state !== "accepted" && fresh.state !== "expired") return "this sale is not waiting for the hawala";
    if (saleByEscrowId(db, hit.dealId)) return "that escrow deal belongs to another sale";
    if (orderByEscrowId(db, hit.dealId)) return "that escrow deal belongs to a large order";
    const t = now();
    const late = giveBack || (fresh.state === "expired" && !stillFits(fresh, t));
    db.transaction(() => {
      const parts = hit.parts.map((p) => ({ id: p.id, usdt: p.amount, toRep: p.toWho, state: "waiting" as const }));
      if (late) {
        // Recorded only to be given back (the keeper settles the deals it knows): nobody is asked to pay it.
        updateSale(db, fresh.id, { escrowId: hit.dealId, escrowBlock: hit.block, parts, state: "returned", doneAt: t }, t);
        return;
      }
      let reservation = fresh.reservation;
      // A late confirmation after the request lapsed: the toman is reserved again (the representative may still give way).
      if (fresh.state === "expired" && fresh.sarrafToman > 0n)
        reservation = reserve(db, fresh.rep, { amount: fresh.sarrafToman, account: fresh.account, method: fresh.method, auto: false, ttl: RESERVE_ON_THE_WAY_S }, t);
      else if (reservation) extendReservation(db, reservation, t + RESERVE_ON_THE_WAY_S);
      updateSale(
        db,
        fresh.id,
        {
          escrowId: hit.dealId,
          escrowBlock: hit.block,
          parts,
          // In the server's clock (a dev chain's clock may run ahead): the time the escrow has LEFT now,
          // by the chain's own head, so a late link never shows the representative more time than it has.
          payBy: t + Math.max(0, hit.payBy - Math.max(hit.blockTime, hit.headTime ?? hit.blockTime)),
          state: "funded",
          reservation,
          fundBy: null,
          doneAt: null,
        },
        t,
      );
      setDealStatus(db, fresh.id, "open", t);
    })();
    deps.onLinked?.(hit.dealId, hit.parts.length);
    return late ? "lapsed" : null;
  }

  /** For a deal the scan found in the escrow (toman-scan.ts): the sales it can be the funding of. */
  const scanFlow: ScanFlow = {
    asked: (owner, amount) => hasUnfundedSale(db, owner, amount),
    fits: (x, fundedAt) =>
      // A sale's lock is always the escrow's shortest; a large order's is longer.
      x.payBy - x.blockTime !== SALE_LOCK_S
        ? []
        : unfundedSales(db, x.owner, x.amount, fundedAt - 86_400)
            .filter((s) => opens(s, x) && fundedInTime(fundedAt, s.createdAt, s.fundBy))
            .map((s) => ({ link: (giveBack) => void attach(lapse(s), { ...x, headTime: x.blockTime + Math.max(0, now() - fundedAt) }, giveBack) })),
  };

  /** Nothing can move any more. A late funding shows as returned at once, but is followed until the escrow really gave it back:
   * the representative could still mark it sent there, and the customer must then be able to answer. */
  const ended = (s: Sale): boolean => s.state === "done" || (s.state === "returned" && s.parts.every((p) => p.state !== "waiting"));

  /** Move the sale to what the escrow says now. */
  async function refresh(s: Sale): Promise<Sale> {
    if (!deps.escrow || s.escrowId === null || s.escrowBlock === null) return s;
    if (ended(s)) return s;
    const parts: PartNow[] = await deps.escrow.partsOf(s.escrowId, s.parts.length, s.escrowBlock);
    const fresh = getSale(db, s.id)!;
    if (ended(fresh)) return fresh;
    const t = now();
    const shown = (p: PartNow): SalePart["state"] => (p.paid ? "confirmed" : p.state);
    const next: SalePart[] = fresh.parts.map((p) => ({ ...p, state: shown(parts.find((x) => x.id === p.id)!) }));
    const has = (st: string) => parts.some((p) => p.state === st);
    if (has("waiting")) {
      if (fresh.state !== "returned") updateSale(db, s.id, { state: "funded", parts: next }, t);
    } else if (has("sent")) {
      updateSale(db, s.id, { state: "sent", parts: next, sentAt: fresh.sentAt ?? t, doneAt: null }, t);
      if (fresh.state === "returned") setDealStatus(db, s.id, "open", t);
    } else if (has("disputed") || has("undecided") || has("confirmed")) {
      updateSale(db, s.id, { state: "disputed", parts: next, sentAt: fresh.sentAt ?? t, doneAt: null }, t);
      setDealStatus(db, s.id, "disputed", t);
    } else {
      // Every part closed: paid in full, given back, or (stage 5) divided by a judge or by both sides.
      updateSale(db, s.id, { parts: next }, t);
      const settings = loadTomanSettings(db);
      const sarrafPart = fresh.parts.filter((p) => !p.toRep).map((p) => parts.find((x) => x.id === p.id)!);
      if (sarrafPart.some((p) => p.bySilence)) noteUnconfirmed(db, fresh.rep, `sale:${s.id}`);
      if (parts.every((p) => p.paid)) completeSale(db, d, settings, getSale(db, s.id)!, t);
      else if (parts.every((p) => !p.paid && p.toPayee === 0n)) endWithoutPayment(db, getSale(db, s.id)!, "returned", t);
      else if (sarrafPart.length > 0 && sarrafPart.every((p) => p.paid)) completeSale(db, d, settings, getSale(db, s.id)!, t);
      else {
        // Divided by a judge or by both sides: the representative paid the share of the sarraf's
        // toman the division gives the sarraf's parts (the hawala it got for them, by amount).
        const held = sarrafPart.reduce((a, p) => a + p.amount, 0n);
        const got = sarrafPart.reduce((a, p) => a + (p.paid ? p.amount : p.toPayee), 0n);
        completeSale(db, d, settings, getSale(db, s.id)!, t, held > 0n ? (fresh.sarrafToman * got) / held : 0n);
      }
    }
    return getSale(db, s.id)!;
  }

  /** Every linked sale the chain may have moved (server.ts runs it every few seconds, and after the keeper acts). */
  async function syncAll(dealId?: bigint): Promise<void> {
    const list = dealId !== undefined ? [saleByEscrowId(db, dealId)].filter((x): x is Sale => !!x) : linkedOpenSales(db);
    for (const s of list) {
      try {
        await refresh(s);
      } catch (e) {
        if (!(e instanceof LedgerTampered)) console.log(`[toman] sync ${s.id}: ${(e as Error).name}`);
      }
    }
  }

  // ------------------------------------------------------------------ routes

  app.get("/toman/rep/code", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!getRep(db, who)) return reply.code(404).send({ error: "not a representative" });
    return { code: repCode(db, who, now()) };
  });

  app.get("/toman/sale/terms", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const q = req.query as { rep?: string; method?: string };
    const method: SaleMethod = q.method === "pol" ? "pol" : "card";
    let r: Rep | undefined;
    let sarraf: string | undefined;
    if (q.rep) {
      const code = codeFromScan(String(q.rep));
      const rep = code ? repOfCode(db, code) : undefined;
      r = rep ? getRep(db, rep) : undefined;
      if (!r) return reply.code(404).send({ error: "no such representative", code: "no-such-representative" });
      sarraf = r.sarraf;
    } else {
      sarraf = deps.homeOf(who);
      if (!sarraf) return reply.code(422).send({ error: "not a member of a sarraf", code: "not-a-member" });
    }
    const settings = loadTomanSettings(db);
    const rate = buyRateToman(db, sarraf);
    const lim = methodLimit(settings, method, r);
    const left7d = settings.deal.perCustomer7d - customerUsed7d(db, who, now());
    let max = min(settings.deal.perDeal, left7d > 0n ? left7d : 0n);
    if (rate) max = min(max, usdtForToman(lim, rate));
    else max = 0n;
    const home = deps.homeOf(who);
    return {
      sarraf: sarrafLabel(sarraf),
      ownSarraf: home === sarraf,
      representative: r ? { handle: deps.handleOf(r.rep), kind: r.kind, open: r.open && !r.paused } : null,
      rate: rate === null ? null : str(rate),
      methods: (r ? r.pays.filter((m) => m === "card" || m === "pol") : ["card", "pol"]) as SaleMethod[],
      methodLimitToman: str(lim),
      maxUsdt: str(max),
      perDealUsdt: str(settings.deal.perDeal),
      left7dUsdt: str(left7d > 0n ? left7d : 0n),
      name: nameTerms(db, deps, who),
    };
  });

  app.post("/toman/sales", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (deps.limited(who, reply)) return reply;
    if (!deps.escrow) return reply.code(503).send({ error: "toman sales are off: the escrow is not deployed here", code: "no-escrow" });
    if (!key) return reply.code(503).send({ error: "toman sales are off: the server has no data key", code: "no-data-key" });
    const b = saleBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const q = b.data;
    const code = codeFromScan(q.rep);
    const repAddr = code ? repOfCode(db, code) : undefined;
    const r = repAddr ? getRep(db, repAddr) : undefined;
    if (!r) return reply.code(404).send({ error: "no such representative", code: "no-such-representative" });
    if (r.rep === who) return reply.code(422).send({ error: "a representative does not sell to itself", code: "own" });
    if (!r.pays.includes(q.method)) return reply.code(422).send({ error: "this representative does not pay that way", code: "method-not-offered" });
    if (q.method === "card" && (!q.card.card || !luhnOk(q.card.card))) return reply.code(422).send({ error: "check the card number", code: "card-invalid" });
    if (q.method === "pol" && (!q.card.sheba || !shebaOk(q.card.sheba))) return reply.code(422).send({ error: "check the شبا", code: "sheba-invalid" });
    const settings = loadTomanSettings(db);
    const rate = buyRateToman(db, r.sarraf);
    if (!rate) return reply.code(422).send({ error: "the sarraf has no published rate", code: "no-rate" });
    const toman = tomanForUsdt(q.usdt, rate);
    if (toman <= 0n) return reply.code(400).send({ error: "amount too small" });
    const t = now();
    const deps2 = { key, settings, homeOf: deps.homeOf, isCertified: deps.isCertified, now: t };
    // Everything below is synchronous: no await between the checks and the writes.
    const check = checkTomanDeal(db, deps2, { customer: who, sarraf: r.sarraf, rep: r.rep, usdt: q.usdt, direction: "customer-sells" });
    if (!check.ok) return reply.code(422).send({ error: check.message, code: check.code, ...(check.most !== undefined ? { most: str(check.most) } : {}) });
    if (!r.open || r.paused) return reply.code(409).send({ error: "this representative is closed now", code: "closed", mostUsdt: "0" });
    let f;
    try {
      f = figuresOf(db, r.rep, settings, d, t)!;
    } catch (e) {
      if (e instanceof LedgerTampered) return reply.code(409).send({ error: "this representative's records do not verify", code: "closed", mostUsdt: "0" });
      throw e;
    }
    // The paying account: one that pays (and has a card, for کارت به کارت) with the most it can still send today.
    const accounts = accountsOf(db, r.rep).filter((a) => a.pays && (q.method !== "card" || a.hasCard));
    let best: { id: string; can: bigint } | null = null;
    for (const a of accounts) {
      const can = accountCanSend(settings, r, f, q.method, a.id);
      if (!best || can > best.can) best = { id: a.id, can };
    }
    const refused = (mostToman: bigint) =>
      reply.code(409).send({ error: "this representative cannot pay that much now", code: "refused", mostUsdt: str(usdtForToman(mostToman, rate)) });
    if (!best) return refused(0n);
    const dec = saleDecision(r, f, toman, autoAcceptLeft(db, r.rep, best.id, q.method, settings, t), best.can);
    if (dec.decision === "refuse") return refused(dec.most);
    const sarrafToman = dec.decision === "ask-representative" ? toman - dec.fromOwn : toman;
    const split = splitHawala(q.usdt, toman, sarrafToman);
    const accept = dec.decision === "accept";
    const answer = settings.repAnswerSeconds;
    const out = db.transaction(() => {
      const opened = openDeal(db, deps2, {
        customer: who,
        sarraf: r.sarraf,
        rep: r.rep,
        usdt: q.usdt,
        direction: "customer-sells",
        card: { ...(q.method === "card" ? { card: q.card.card } : { sheba: q.card.sheba }), holder: q.card.holder },
      });
      if (!opened.ok) return opened;
      const reservation =
        sarrafToman > 0n
          ? reserve(db, r.rep, { amount: sarrafToman, account: best!.id, method: q.method, auto: accept, ttl: accept ? FUND_WINDOW_S : answer + FUND_WINDOW_S }, t)
          : null;
      insertSale(db, {
        id: opened.deal.id,
        customer: who,
        rep: r.rep,
        sarraf: r.sarraf,
        method: q.method,
        usdt: q.usdt,
        toman,
        rate,
        sarrafToman,
        ownToman: toman - sarrafToman,
        toSarrafUsdt: split.toSarraf,
        toRepUsdt: split.toRep,
        account: best!.id,
        reservation,
        auto: accept,
        state: accept ? "accepted" : "asking",
        answerBy: accept ? null : t + answer,
        fundBy: accept ? t + FUND_WINDOW_S : null,
        createdAt: t,
      });
      return { ok: true as const, id: opened.deal.id };
    })();
    if (!out.ok) return reply.code(422).send({ error: out.message, code: out.code });
    return reply.code(201).send({ sale: view(getSale(db, out.id)!, "customer") });
  });

  app.get("/toman/sales", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    return { sales: salesOf(db, who).map((s) => lapse(s)).map((s) => view(s, roleOf(s, who)!)) };
  });

  app.get("/toman/sales/:id", async (req, reply) => {
    const p = party((req.params as { id: string }).id, deps.reader(req), reply);
    if (!p) return reply;
    return view(p.s, p.role);
  });

  app.post("/toman/sales/:id/answer", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "representative") return reply.code(403).send({ error: "the representative answers" });
    const b = answerBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (p.s.state !== "asking") return reply.code(409).send({ error: p.s.state === "expired" ? "the 5 minutes have passed" : "nothing to answer", code: p.s.state });
    const t = now();
    if (!b.data.accept) endWithoutPayment(db, p.s, "declined", t);
    else {
      updateSale(db, p.s.id, { state: "accepted", answerBy: null, fundBy: t + FUND_WINDOW_S }, t);
      if (p.s.reservation) extendReservation(db, p.s.reservation, t + FUND_WINDOW_S);
    }
    return { sale: view(getSale(db, p.s.id)!, "representative") };
  });

  app.post("/toman/sales/:id/sync", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (deps.limited(who!, reply)) return reply;
    const b = syncBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    let s = p.s;
    try {
      if (b.data.txHash && s.escrowId === null) {
        if (p.role !== "customer") return reply.code(403).send({ error: "the customer's funding links the sale" });
        if (s.state !== "accepted" && s.state !== "expired") return reply.code(409).send({ error: "this sale is not waiting for the hawala", code: s.state });
        const err = await link(s, b.data.txHash as Hex);
        if (err) return reply.code(409).send(err === "lapsed" ? { error: "the request lapsed and can no longer be paid: the hawala comes back in 15 minutes", code: "lapsed" } : { error: err, code: "not-linked" });
        s = getSale(db, s.id)!;
      }
      s = await refresh(s);
    } catch (e) {
      if (e instanceof LedgerTampered) return reply.code(409).send({ error: "the representative's records do not verify" });
      console.log(`[toman] sync: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    return { sale: view(s, p.role) };
  });

  app.get("/toman/sales/:id/card", async (req, reply) => {
    const p = party((req.params as { id: string }).id, deps.reader(req), reply);
    if (!p) return reply;
    if (!key) return reply.code(503).send({ error: "toman cards are off: the server has no data key" });
    // The customer has it on the phone; the paying representative and the sarraf get it once the hawala is held.
    if (p.role === "customer" || (p.s.state !== "funded" && p.s.state !== "sent")) return reply.code(404).send({ error: "no card to show" });
    const card = dealCard(db, key, p.s.id);
    if (!card) return reply.code(404).send({ error: "no card on this sale" });
    reply.header("cache-control", "no-store");
    return { card, bank: null };
  });

  app.post("/toman/sales/:id/receipt", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "representative") return reply.code(403).send({ error: "the paying representative attaches the receipt" });
    if (deps.limited(who!, reply)) return reply;
    if (!key || !deps.escrow) return reply.code(503).send({ error: "toman receipts are off here" });
    if (p.s.state !== "funded" || p.s.escrowId === null) return reply.code(409).send({ error: "this sale is not waiting for a payment", code: p.s.state });
    if (p.s.payBy !== null && now() >= p.s.payBy) return reply.code(409).send({ error: "the 15 minutes have passed", code: "too-late" });
    const b = receiptBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const img = parseImage(b.data.image);
    if (!img) return reply.code(400).send({ error: "attach the receipt as a png, jpeg or webp image, at most 3 MB" });
    const code = normalizeCode(b.data.code);
    if (!/^[0-9A-Z]{3,40}$/.test(code)) return reply.code(400).send({ error: "the tracking number: 3 to 40 digits or letters" });
    const receiptHash = receiptHashOf(img.bytes) as Hex;
    const codeHash = codeHashOf(key, code);
    try {
      const [a, c] = await Promise.all([deps.escrow.evidenceUsed(receiptHash), deps.escrow.evidenceUsed(codeHash)]);
      if (a || c) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    const r = storeReceipt(db, key, p.s.id, { mime: img.mime, bytes: img.bytes, code, codeLabel: b.data.codeLabel }, now());
    if (!r.ok) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
    return {
      receiptHash: r.receiptHash,
      codeHash: r.codeHash,
      dealId: str(p.s.escrowId),
      partIds: p.s.parts.filter((x) => (x.state ?? "waiting") === "waiting").map((x) => x.id),
    };
  });

  app.get("/toman/sales/:id/receipt", async (req, reply) => {
    const p = party((req.params as { id: string }).id, deps.reader(req), reply);
    if (!p) return reply;
    if (!key) return reply.code(503).send({ error: "toman receipts are off here" });
    const img = receiptImage(db, key, p.s.id);
    if (!img) return reply.code(404).send({ error: "no receipt" });
    reply.header("cache-control", "private, no-store").header("content-type", img.mime);
    return reply.send(img.bytes);
  });

  return { syncAll, scanFlow };
}
