/**
 * Flows 3 and 4, large orders with splitting: the routes. toman-orders.ts
 * keeps the records, toman-split.ts splits (pure), toman-store.ts holds the
 * rules shared with the other flows (the one deal check, the figures, the
 * ledger), toman-escrow-chain.ts reads the escrow.
 *
 *   GET  /toman/order/terms                    rate, most, name, longest finish time (the customer)
 *   POST /toman/orders                         ask for a price: the شبا (sell) or paying accounts (buy)
 *   GET  /toman/orders                         every order I am a party to
 *   GET  /toman/orders/:id                     one order, as my side sees it
 *   POST /toman/orders/:id/cancel              the customer, before the hawala is in
 *   POST /toman/orders/:id/decline             the sarraf will not give a price
 *   GET  /toman/orders/:id/plan                the suggested split (the sarraf), with the shortfall
 *   POST /toman/orders/:id/quote               firm rate + finish time + split (edited or not); dryRun checks only
 *   POST /toman/orders/:id/sync                link the funding, a reassignment; re-read the escrow
 *   POST /toman/orders/:id/parts/:p/answer     the representative accepts or declines its part (30 minutes)
 *   POST /toman/orders/:id/reassign            the sarraf gives a declined part to others (or back to the customer)
 *   GET  /toman/orders/:id/parts/:p/pay-to     the account to pay: only the part's payer, while it waits
 *   POST /toman/orders/:id/parts/:p/receipt    the payer's receipt + tracking code → the hashes for markSent
 *   GET  /toman/orders/:id/parts/:p/receipt    the receipt image, to the part's parties
 *   POST /toman/orders/:id/parts/:p/received   flow 4: the representative checked its bank and the name
 *
 * A large order is with the customer's OWN sarraf (it approves large orders);
 * representatives pay (flow 3) or receive (flow 4) each part. Shops do not use
 * their own toman here (design decision 4). Members and shops never see an
 * address or a transaction: the one exception is `fund` (and the sarraf's
 * reassignment calls), the call the party's own app sends.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { TOMAN_KIND_PURCHASE, TOMAN_KIND_SALE, tomanDealData, type Hex } from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { DataKey } from "./toman-crypto.js";
import { addWorkingDays, isWorkingDay, localDayOf, localMidnight, loadTomanSettings, type TomanSettings } from "./toman-settings.js";
import {
  accountNumber,
  accountsOf,
  checkedName,
  checkTomanDeal,
  customerUsed7d,
  figuresOf,
  getRep,
  LedgerTampered,
  luhnOk,
  NAME_RE_BAD,
  nameTerms,
  noteUnconfirmed,
  openDeal,
  repsOf,
  setDealStatus,
  shebaOk,
  type Deployment,
} from "./toman-store.js";
import { incomingToman, purchaseByEscrowId, tomanToPay } from "./toman-purchases.js";
import { codeHashOf, normalizeCode, parseImage, receiptHashOf, saleByEscrowId, tomanForUsdt } from "./toman-sales.js";
import { buyRateToman } from "./toman-sale-routes.js";
import { sellRateToman } from "./toman-purchase-routes.js";
import type { EscrowChain, FundedDeal, OnLinked, PartNow } from "./toman-escrow-chain.js";
import { fundedInTime, type ScanFlow } from "./toman-scan.js";
import type { TomanAnswers } from "./toman-answers.js";
import {
  arrivalTime,
  CUSTOMER,
  CUSTOMER_SHEBA,
  planViolationsOverDays,
  splitOverDays,
  type BankAccount,
  type BuyCustomer,
  type Candidate,
  type DayPart,
  type Method,
  type PlanBase,
  type PlanDay,
  type Role,
  type SellCustomer,
} from "./toman-split.js";
import {
  bankOf,
  bookPart,
  orderRef,
  endOrder,
  getOrder,
  getPart,
  getPending,
  insertOrder,
  insertPart,
  isLate,
  linkedOpenOrders,
  MAX_FINISH_S,
  MAX_ORDER_PARTS,
  openOrderOf,
  orderAccounts,
  orderByEscrowId,
  hasUnfundedOrder,
  unfundedOrders,
  ordersOf,
  partReceipt,
  partReceiptImage,
  partsOfOrder,
  QUOTE_WINDOW_S,
  setLate,
  setPending,
  setPlannedParts,
  storePartReceipt,
  updateOrder,
  updatePart,
  usdtOfParts,
  type CustomerAccount,
  type NewPart,
  type Order,
  type OrderPart,
  type Pending,
} from "./toman-orders.js";

export interface TomanOrderDeps {
  db: DB;
  d: Deployment;
  key: DataKey | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  homeOf: (account: string) => string | undefined;
  isSarraf: (account: string) => boolean;
  isCertified: (sarraf: string) => boolean;
  sarrafName: (sarraf: string) => string | null;
  handleOf: (account: string) => string | null;
  escrow: EscrowChain | null;
  now: () => number;
  limited: (who: string, reply: FastifyReply) => boolean;
  answers?: TomanAnswers;
  onLinked?: OnLinked;
  /** A price that ended at this moment may still turn out to be taken (toman-scan.ts). */
  searching?: (until: number | null, owner: string, amount: bigint) => boolean;
}

type Who = "customer" | "sarraf" | "representative";
const ZERO = "0x0000000000000000000000000000000000000000";
const str = (x: bigint) => x.toString();
const max0 = (a: bigint) => (a > 0n ? a : 0n);
const lc = (a: string) => a.toLowerCase();
/** Bank hours: a later day's transfers are planned from 09:00 local time. */
const DAY_START_MINUTE = 9 * 60;
/** The longest promise: one working week. */
export const MAX_WORKING_DAYS = 5;

const usdtStr = z.string().regex(/^\d{1,15}$/, "USDT base units, digits only").transform(BigInt);
const tomanStr = z.string().regex(/^\d{1,16}$/, "whole toman, digits only").transform(BigInt);
const holder = z
  .string()
  .max(100)
  .refine((s) => s.trim().length > 0 && s === s.trim(), "name: 1..100 characters, trimmed")
  .refine((s) => !NAME_RE_BAD.test(s), "name has control characters");
const accountIn = z
  .object({ sheba: z.string().regex(/^IR\d{24}$/).optional(), card: z.string().regex(/^\d{16}$/).optional(), holder })
  .strict()
  .refine((a) => !!a.sheba || !!a.card, "a شبا or a card number");
const askBody = z
  .object({ direction: z.enum(["sell", "buy"]), usdt: usdtStr, accounts: z.array(accountIn).min(1).max(2) })
  .strict();
const methodZ = z.enum(["card", "pol", "paya", "satna"]);
const planPart = z
  .object({
    rep: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    method: methodZ,
    toman: tomanStr,
    /** The representative's account. */
    account: z.string().min(1).max(64),
    /** The customer's: "sheba" (a sale) or "c0" / "c1" (a purchase's paying accounts). */
    customerAccount: z.string().regex(/^(sheba|c[01])$/),
    day: z.number().int().min(0).max(MAX_WORKING_DAYS + 1),
  })
  .strict();
const quoteBody = z
  .object({
    rate: tomanStr,
    workingDays: z.number().int().min(1).max(MAX_WORKING_DAYS),
    parts: z.array(planPart).min(1).max(MAX_ORDER_PARTS).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();
const answerBody = z.object({ accept: z.boolean() }).strict();
const syncBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() }).strict();
const reassignBody = z.object({ idx: z.number().int().min(0).max(MAX_ORDER_PARTS - 1), giveBack: z.boolean().optional() }).strict();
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
const receivedBody = z.object({ nameMatches: z.boolean() }).strict();

/** What a part shows: the escrow's state, and for a closed one whether its hawala went to the payee. */
const outcomeOf = (p: OrderPart) => (!p.closed ? null : p.paid ? "paid" : p.toPayee === 0n ? "returned" : "divided");
const isSent = (p: OrderPart) => p.chain !== "waiting" && !(p.closed && !p.paid && p.toPayee === 0n && p.sentAt === null);
const isConfirmed = (p: OrderPart) => p.chain === "confirmed" || p.paid;

export function registerTomanOrderRoutes(app: FastifyInstance, deps: TomanOrderDeps) {
  const { db, d, key, now } = deps;
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };
  const sarrafLabel = (sarraf: string) => ({ name: deps.sarrafName(sarraf), handle: deps.handleOf(sarraf) });
  const bad = (reply: FastifyReply, e: z.ZodError) => reply.code(400).send({ error: e.issues[0]?.message ?? "bad request" });

  const roleOf = (o: Order, who: string): Who | null => {
    if (who === o.customer) return "customer";
    if (who === o.sarraf) return "sarraf";
    return db.prepare("SELECT 1 FROM toman_order_parts WHERE order_id = ? AND rep = ?").get(o.id, who) ? "representative" : null;
  };

  /** Deadlines nobody acted on: a request or a price lapses; a part nobody accepted in 30 minutes is declined. */
  const lapse = (o: Order): Order => {
    const t = now();
    if (o.state === "asking" && t > o.askUntil) endOrder(db, o, "expired", t);
    else if (o.state === "quoted" && o.escrowId === null && o.quoteUntil !== null && t > o.quoteUntil) endOrder(db, o, "expired", t);
    else if (o.state === "funded" && o.direction === "sell") {
      for (const p of partsOfOrder(db, o.id))
        if (p.offer === "offered" && p.answerBy !== null && t > p.answerBy && p.chain === "waiting" && !p.closed)
          updatePart(db, o.id, p.idx, { offer: "declined", declinedBy: [...new Set([...p.declinedBy, p.rep])] });
      return o;
    } else return o;
    return getOrder(db, o.id)!;
  };

  const party = (id: string, who: string | null, reply: FastifyReply): { o: Order; role: Who } | null => {
    if (!who) {
      reply.code(401).send(unauth);
      return null;
    }
    const o0 = getOrder(db, id);
    const role = o0 ? roleOf(o0, who) : null;
    if (!o0 || !role) {
      reply.code(404).send({ error: "no such order" });
      return null;
    }
    return { o: lapse(o0), role };
  };

  // ------------------------------------------------------------------ planning

  /** Unix seconds of each day a plan may use, from now to the promised time: now, then each working day at 09:00. */
  function dayTimes(t: number, promisedBy: number, settings: TomanSettings): number[] {
    const out = [t];
    let day = localDayOf(t, settings).day;
    for (let i = 0; i < 30 && out.length < MAX_WORKING_DAYS + 2; i++) {
      day++;
      if (!isWorkingDay(day, settings)) continue;
      const at = localMidnight(day, settings) + DAY_START_MINUTE * 60;
      if (at > promisedBy) break;
      out.push(at);
    }
    return out;
  }

  /** The promised finish time for `workingDays`: never past the escrow's longest. */
  const finishFor = (t: number, workingDays: number, settings: TomanSettings) => Math.min(addWorkingDays(t, workingDays, settings), t + MAX_FINISH_S);

  /**
   * The candidates on one day, as that day's figures say (other deals' use of
   * that day's limits included): the sarraf's representatives, not paused, and
   * still the sarraf's. Flow 3: what each can pay out, by the ways the sarraf
   * lets it pay. Flow 4: those that take transfers, can still receive, and
   * have an account number stored for customers to pay into.
   */
  function candidatesOn(o: Order, t: number, settings: TomanSettings, exclude: ReadonlySet<string>): { list: Candidate[]; roles: Map<string, Role> } {
    const list: Candidate[] = [];
    const roles = new Map<string, Role>();
    for (const r of repsOf(db, o.sarraf)) {
      if (r.paused || exclude.has(r.rep) || r.rep === o.customer) continue;
      const home = deps.homeOf(r.rep);
      const stillHis = r.kind === "shop" ? home === r.sarraf : r.rep === r.sarraf || home === undefined || home === r.sarraf;
      if (!stillHis) continue;
      let f;
      try {
        f = figuresOf(db, r.rep, settings, d, t, now());
      } catch (e) {
        if (e instanceof LedgerTampered) continue;
        throw e;
      }
      if (!f) continue;
      const role: Role = r.rep === o.sarraf ? "sarraf" : r.kind;
      roles.set(r.rep, role);
      if (o.direction === "sell") {
        list.push({ id: r.rep, role, accounts: f.bankAccounts, readyToPay: f.readyToPay, readyAllDays: f.readyAllDays, limits: r.limits, methods: r.pays as Method[] });
      } else {
        if (!r.receives.includes("transfer") || f.stopReceiving) continue;
        const stored = new Map(accountsOf(db, r.rep).map((a) => [a.id, a]));
        const accounts: BankAccount[] = f.bankAccounts.map((a) => {
          const s = stored.get(a.id);
          return { ...a, receives: a.receives && !!s?.hasNumber, hasCard: !!s?.hasNumber && a.hasCard !== false, hasSheba: !!s?.hasSheba };
        });
        list.push({ id: r.rep, role, accounts, readyToPay: 0n, held: f.held + incomingToman(db, r.rep, t, undefined, now()), ceiling: r.ceiling, limits: r.limits });
      }
    }
    return { list, roles };
  }

  function customerOf(o: Order): { sell: SellCustomer | null; buy: BuyCustomer | null; accounts: CustomerAccount[] } {
    const accounts = orderAccounts(db, key, o.id) ?? [];
    if (o.direction === "sell") return { sell: { hasCard: !!accounts[0]?.card, polReceivedToday: 0 }, buy: null, accounts };
    return {
      sell: null,
      buy: {
        accounts: accounts.map((a, i) => ({ id: `c${i}`, bank: a.bank, kind: "personal" as const, receives: false, pays: true, hasCard: !!a.card, hasSheba: !!a.sheba, usage: {} })),
      },
      accounts,
    };
  }

  /** The days of a plan for `amount` toman of order `o`, from `t` to `promisedBy` (unix seconds). */
  function planInput(o: Order, amount: bigint, t: number, promisedBy: number, settings: TomanSettings, exclude: ReadonlySet<string> = new Set()) {
    const c = customerOf(o);
    const roles = new Map<string, Role>();
    const days: PlanDay[] = dayTimes(t, promisedBy, settings).map((at) => {
      const on = candidatesOn(o, at, settings, exclude);
      for (const [k, v] of on.roles) roles.set(k, v);
      return { now: at * 1000, candidates: on.list, customer: (c.sell ?? c.buy)! };
    });
    const base: PlanBase = { amount, direction: o.direction === "sell" ? "customerSells" : "customerBuys", promisedBy: promisedBy * 1000, limits: settings.bankLimits };
    return { base, days, roles, accounts: c.accounts };
  }

  const totalToman = (o: Order, rate: bigint) => (o.direction === "sell" ? tomanForUsdt(o.usdt, rate) : tomanToPay(o.usdt, rate));
  const defaultRate = (o: Order) => (o.direction === "sell" ? buyRateToman(db, o.sarraf) : sellRateToman(db, o.sarraf));

  /** A plan part on the wire (the sarraf's desk), and back. */
  const partWire = (p: DayPart, days: PlanDay[]) => {
    const sells = p.from.owner !== CUSTOMER;
    return {
      rep: sells ? p.from.owner : p.to.owner,
      handle: deps.handleOf(sells ? p.from.owner : p.to.owner),
      role: p.role,
      method: p.method,
      toman: str(p.amount),
      account: sells ? p.from.accountId : p.to.accountId,
      customerAccount: sells ? p.to.accountId : p.from.accountId,
      day: p.day,
      payOn: Math.floor(days[p.day]!.now / 1000),
      arrivesAt: Math.floor(p.arrivesAt / 1000),
    };
  };
  const fromWire = (o: Order, w: z.infer<typeof planPart>, i: number, roles: Map<string, Role>): DayPart => {
    const rep = lc(w.rep);
    const sells = o.direction === "sell";
    return {
      id: `e${i + 1}`,
      candidateId: rep,
      role: roles.get(rep) ?? "shop",
      method: w.method,
      amount: w.toman,
      from: sells ? { owner: rep, accountId: w.account } : { owner: CUSTOMER, accountId: w.customerAccount },
      to: sells ? { owner: CUSTOMER, accountId: CUSTOMER_SHEBA } : { owner: rep, accountId: w.account },
      arrivesAt: 0,
      day: w.day,
    };
  };

  // ------------------------------------------------------------------ views

  const shown = (n: { name: string; sarraf: string; method: string; checkedAt: number } | null) =>
    n && { name: n.name, by: sarrafLabel(n.sarraf), method: n.method, checkedAt: n.checkedAt };

  const tail = (a: CustomerAccount | undefined) => (a ? (a.sheba ? `…${a.sheba.slice(-4)}` : a.card ? `…${a.card.slice(-4)}` : "") : "");

  function partView(o: Order, p: OrderPart, role: Who, accounts: CustomerAccount[] | null) {
    const r = getRep(db, p.rep);
    const rc = partReceipt(db, key, o.id, p.idx);
    const repAcct = accountsOf(db, p.rep, true).find((a) => a.id === (o.direction === "sell" ? p.fromAccount : p.toAccount));
    // Flow 4: the account the customer pays this part from, as it named it before paying (the representative checks it in its bank).
    const fromCustomer = o.direction === "buy" ? accounts?.[Number(p.fromAccount.slice(1))] : undefined;
    const base = {
      idx: p.idx,
      toman: str(p.toman),
      rial: str(p.toman * 10n),
      usdt: str(p.usdt),
      method: p.method,
      payOn: p.payOn,
      arrivesAt: p.arrivesAt,
      state: p.chain,
      outcome: outcomeOf(p),
      sentAt: p.sentAt,
      representative: { handle: deps.handleOf(p.rep), kind: r?.kind ?? "shop", isSarraf: p.rep === o.sarraf },
      account: repAcct ? { bank: repAcct.bank, kind: repAcct.kind } : null,
      receipt: rc,
      silence: !p.paid && !p.closed && o.escrowId !== null ? (deps.answers?.open(o.escrowId, p.idx) ?? null) : null,
      ...(fromCustomer ? { from: { holder: fromCustomer.holder, ends: tail(fromCustomer) } } : {}),
    };
    if (role === "customer")
      return { ...base, usuallyAnswers: o.direction === "buy" && o.escrowId !== null && (p.chain === "waiting" || p.chain === "sent") ? (deps.answers?.speed(p.rep) ?? null) : null };
    const ext = { ...base, offer: p.offer, answerBy: p.offer === "offered" ? p.answerBy : null };
    if (role === "sarraf") return { ...ext, representativeAddress: p.rep, declined: p.declinedBy.length };
    return ext;
  }

  function fundCall(o: Order, parts: OrderPart[]): { escrow: string; data: Hex; usdt: string; trancheId?: string } | undefined {
    if (!deps.escrow || o.state !== "quoted" || o.finishBy === null || (o.quoteUntil ?? 0) < now()) return undefined;
    const finish = BigInt(Math.max(15 * 60, Math.min(MAX_FINISH_S, o.finishBy - now())));
    const legs = parts.map((p) => ({ amount: p.usdt, who: p.rep as Hex, payee: (o.direction === "sell" ? o.sarraf : ZERO) as Hex }));
    const data =
      o.direction === "sell" ? tomanDealData(TOMAN_KIND_SALE, o.sarraf as Hex, finish, legs) : tomanDealData(TOMAN_KIND_PURCHASE, o.customer as Hex, finish, legs);
    return { escrow: deps.escrow.address, data, usdt: str(o.usdt), ...(o.direction === "buy" ? { trancheId: str(BigInt(o.sarraf)) } : {}) };
  }

  function view(o: Order, role: Who, who: string) {
    const all = partsOfOrder(db, o.id);
    const accounts = orderAccounts(db, key, o.id);
    const mine = role === "representative" ? all.filter((p) => p.rep === who) : all;
    const pending = role === "sarraf" ? getPending(db, o.id) : null;
    const base = {
      id: o.id,
      role,
      direction: o.direction,
      state: o.state,
      usdt: str(o.usdt),
      rate: o.rate === null ? null : str(o.rate),
      toman: o.toman === null ? null : str(o.toman),
      finishBy: o.finishBy,
      quoteUntil: o.state === "quoted" ? o.quoteUntil : null,
      askUntil: o.state === "asking" ? o.askUntil : null,
      payBy: o.payBy,
      createdAt: o.createdAt,
      doneAt: o.doneAt,
      sarraf: sarrafLabel(o.sarraf),
      counts: { parts: all.length, sent: all.filter(isSent).length, confirmed: all.filter(isConfirmed).length },
      parts: mine.map((p) => partView(o, p, role, accounts)),
      escrow: o.escrowId === null ? null : { dealId: str(o.escrowId) },
      late: isLate(db, o.id),
      ...(o.state === "expired" && o.escrowId === null && o.quotedAt !== null && deps.searching?.(o.quoteUntil, o.direction === "sell" ? o.customer : o.sarraf, o.usdt) ? { searching: true } : {}),
    };
    if (role === "customer") {
      const own = accounts ?? [];
      const fund = o.direction === "sell" ? fundCall(o, all) : undefined;
      return { ...base, accounts: own.map((a) => ({ ends: tail(a), holder: a.holder, kind: a.sheba ? "sheba" : "card" })), ...(fund ? { fund } : {}) };
    }
    const n = checkedName(db, key, o.customer, deps.homeOf(o.customer));
    const customer = { handle: deps.handleOf(o.customer), checkedName: shown(n) };
    if (role === "representative") return { ...base, customer, counts: undefined };
    const fund = o.direction === "buy" ? fundCall(o, all) : undefined;
    return {
      ...base,
      customer: { ...customer, address: o.customer, accounts: (accounts ?? []).map((a) => ({ ends: tail(a), holder: a.holder, bank: a.bank })) },
      needsReassign: o.direction === "sell" ? all.filter((p) => p.offer === "declined" && !p.closed && p.chain === "waiting").map((p) => p.idx) : [],
      pending: pending ? { calls: pending.calls, at: pending.at } : null,
      ...(fund ? { fund } : {}),
    };
  }

  // ------------------------------------------------------------------ the escrow

  /** Is this escrow deal what the order's own funding call opens? */
  const opens = (o: Order, x: FundedDeal): boolean => {
    const parts = partsOfOrder(db, o.id);
    const sells = o.direction === "sell";
    const slack = 15 * 60;
    return (
        x.owner === (sells ? o.customer : o.sarraf) &&
        x.customer === o.customer &&
        x.sarraf === o.sarraf &&
        x.customerPays === !sells &&
        x.floatRep === ZERO &&
        x.amount === o.usdt &&
        x.parts.length === parts.length &&
        x.parts.every((q, i) => q.who === parts[i]!.rep && q.amount === parts[i]!.usdt && !q.toWho) &&
        // The promised time: never a longer lock than the firm price said, and never a shorter one
        // (the representatives' later-day parts must still be payable before the escrow's time runs out).
        x.payBy - x.blockTime <= (o.finishBy ?? 0) - (o.quotedAt ?? 0) + slack &&
        x.payBy - x.blockTime >= (o.finishBy ?? 0) - (o.quoteUntil ?? 0) - slack
    );
  };

  /** Link the funding transaction (the customer's for a sale, the sarraf's for a purchase) from its own events. */
  async function link(o: Order, txHash: Hex): Promise<string | null> {
    if (!deps.escrow) return "the toman escrow is not deployed here";
    const hit = (await deps.escrow.fundedIn(txHash)).find((x) => opens(o, x));
    return hit ? attach(o, hit, false) : "that transaction did not open this order in the escrow";
  }

  function attach(o: Order, hit: FundedDeal, giveBack: boolean): string | null {
    const parts = partsOfOrder(db, o.id);
    const sells = o.direction === "sell";
    const fresh = getOrder(db, o.id)!;
    if (fresh.escrowId !== null) return fresh.escrowId === hit.dealId ? null : "this order is already linked";
    // A funding that landed after the price lapsed, was declined or cancelled is still recorded (the
    // hawala is in the escrow either way), but only to give it back: no limit or toman was kept for it.
    const late = giveBack || fresh.state !== "quoted" || (fresh.quoteUntil ?? 0) < now();
    if (late && !(["quoted", "expired", "cancelled", "declined"].includes(fresh.state) && fresh.quotedAt !== null)) return "this order is not waiting for the hawala";
    if (orderByEscrowId(db, hit.dealId)) return "that escrow deal belongs to another order";
    if (saleByEscrowId(db, hit.dealId) || purchaseByEscrowId(db, hit.dealId)) return "that escrow deal belongs to another deal";
    const t = now();
    const settings = loadTomanSettings(db);
    db.transaction(() => {
      updateOrder(
        db,
        fresh.id,
        {
          escrowId: hit.dealId,
          escrowBlock: hit.block,
          payBy: t + Math.max(0, hit.payBy - Math.max(hit.blockTime, hit.headTime ?? hit.blockTime)),
          state: "funded",
          doneAt: null,
        },
        t,
      );
      setLate(db, fresh.id, late);
      if (late) {
        // Nobody pays a late order: every part waits to be given back (the sarraf's desk, or the time running out).
        for (const p of parts) updatePart(db, o.id, p.idx, { offer: "declined", answerBy: null });
        setDealStatus(db, fresh.id, "cancelled", t);
      } else {
        // Flow 3: each representative now has its 30 minutes to accept its part.
        if (sells) for (const p of parts) updatePart(db, o.id, p.idx, { offer: "offered", answerBy: t + settings.partAcceptSeconds });
        setDealStatus(db, fresh.id, "open", t);
      }
    })();
    deps.onLinked?.(hit.dealId, hit.parts.length);
    return null;
  }

  /** For a deal the scan found in the escrow (toman-scan.ts): the orders it can be the funding of. */
  const scanFlow: ScanFlow = {
    asked: (owner, amount) => hasUnfundedOrder(db, owner, amount),
    fits: (x, fundedAt) =>
      unfundedOrders(db, x.owner, x.customer, x.amount, fundedAt - 7 * 86_400)
        .filter((o) => opens(o, x) && fundedInTime(fundedAt, o.quotedAt ?? o.createdAt, o.quoteUntil))
        .map((o) => ({ link: (giveBack) => void attach(lapse(o), { ...x, headTime: x.blockTime + Math.max(0, now() - fundedAt) }, giveBack) })),
  };

  /** The calls of a reassignment the escrow does not show yet, in order. */
  function remainingCalls(pend: Pending, chain: PartNow[]): Pending["calls"] {
    const expectCount = pend.count + pend.parts.filter((x) => x.idx >= pend.count).length;
    let count = pend.count;
    const out: Pending["calls"] = [];
    for (const c of pend.calls) {
      const i = Number(c.args[1]);
      if (c.fn === "splitPart") {
        if (chain.length > count) count++;
        else out.push(c);
      } else if (c.fn === "returnToOwner") {
        if (chain[i]?.state !== "closed") out.push(c);
      } else {
        const who = (c.args[2] ?? "").toLowerCase();
        const payer = (chain[i]?.payer ?? "").toLowerCase();
        // Unassigning before a split is moot once every split is there and later calls name the payer.
        const moot = who === ZERO && chain.length >= expectCount && pend.calls.some((x) => x.fn === "splitPart");
        if (payer !== who && !moot && !(who === ZERO && chain[i]?.state === "closed")) out.push(c);
      }
    }
    return out;
  }

  /** A reassignment the sarraf sent, once the escrow shows it: the parts move to their new representatives. */
  function applyPending(o: Order, pend: Pending, chain: PartNow[], t: number, settings: TomanSettings): void {
    const expectCount = pend.count + pend.parts.filter((x) => x.idx >= pend.count).length;
    if (chain.length !== expectCount) return;
    for (const x of pend.parts) {
      const c = chain[x.idx];
      if (!c || c.amount !== BigInt(x.usdt)) return;
      if (x.rep === null ? c.state !== "closed" : (c.payer ?? "") !== x.rep) return;
    }
    db.transaction(() => {
      for (const x of pend.parts) {
        if (x.rep === null || !x.part) continue; // given back: the part closes from the chain's own state
        const fields = {
          rep: x.rep,
          role: x.part.role,
          method: x.part.method,
          toman: BigInt(x.part.toman),
          usdt: BigInt(x.usdt),
          fromAccount: x.part.fromAccount,
          toAccount: x.part.toAccount,
          payOn: x.part.payOn,
          arrivesAt: x.part.arrivesAt,
        };
        const old = getPart(db, o.id, x.idx);
        if (old) updatePart(db, o.id, x.idx, { ...fields, offer: "offered", answerBy: t + settings.partAcceptSeconds });
        else insertPart(db, o, { ...fields, idx: x.idx, offer: "offered", answerBy: t + settings.partAcceptSeconds, declinedBy: x.part.declinedBy ?? [] });
      }
      setPending(db, o.id, null);
    })();
  }

  /** Move the order and its parts to what the escrow says now; book the parts that moved toman. */
  async function refresh(o: Order): Promise<Order> {
    if (!deps.escrow || o.escrowId === null || o.escrowBlock === null || o.state !== "funded") return o;
    const rows = partsOfOrder(db, o.id);
    const count = deps.escrow.partCount ? await deps.escrow.partCount(o.escrowId) : rows.length;
    const chain = await deps.escrow.partsOf(o.escrowId, count, o.escrowBlock);
    const t = now();
    const settings = loadTomanSettings(db);
    const pend = getPending(db, o.id);
    if (pend) applyPending(o, pend, chain, t, settings);
    const fresh = getOrder(db, o.id)!;
    if (fresh.state !== "funded") return fresh;
    for (const p of partsOfOrder(db, o.id)) {
      const c = chain[p.idx];
      if (!c) continue;
      const closed = c.state === "closed";
      const patch: Parameters<typeof updatePart>[3] = { chain: c.paid ? "confirmed" : c.state, paid: c.paid, toPayee: c.toPayee, closed };
      if (c.state !== "waiting" && p.sentAt === null && (c.state !== "closed" || c.paid || c.toPayee > 0n)) patch.sentAt = t;
      // The sarraf may move a waiting part on chain itself (assignPayer): a part whose payer is not the
      // representative here is nobody's to pay or to book until a reassignment the indexer made says who.
      const moved = o.direction === "sell" && c.payer !== undefined && c.payer.toLowerCase() !== p.rep;
      if (moved && p.offer !== "declined" && !c.paid && c.toPayee === 0n) patch.offer = "declined";
      updatePart(db, o.id, p.idx, patch);
      const now2 = getPart(db, o.id, p.idx)!;
      if (now2.booked) continue;
      if (moved && (c.paid || c.toPayee > 0n)) {
        console.warn(`[toman] order ${o.id} part ${p.idx}: paid by a payer the order does not know; not booked`);
        updatePart(db, o.id, p.idx, { closed: true });
        continue;
      }
      if (c.bySilence) noteUnconfirmed(db, p.rep, orderRef(now2));
      // Flow 4: the representative's own confirmation is the toman arriving; one that only silence
      // counted as received is booked with its payout (until then "not received" still stops it).
      // Flow 3: the payout to the sarraf.
      if (o.direction === "buy" && (c.paid || (c.state === "confirmed" && !c.bySilence))) bookPart(db, d, settings, now2, now2.toman, t);
      else if (o.direction === "sell" && c.paid) bookPart(db, d, settings, now2, now2.toman, t);
      else if (closed && c.toPayee > 0n && !c.paid) {
        // Divided by a judge or both sides: the toman for the payee's share moved. Booked at once (stage 5 may correct it).
        console.warn(`[toman] order ${o.id} part ${p.idx}: closed divided`);
        bookPart(db, d, settings, now2, c.amount > 0n ? (now2.toman * c.toPayee) / c.amount : 0n, t);
      } else if (closed) updatePart(db, o.id, p.idx, { closed: true });
    }
    const after = partsOfOrder(db, o.id);
    // Every part the escrow has must be one the order knows (a reassignment half sent leaves new ones).
    if (after.length && after.length === chain.length && after.every((p) => p.closed)) {
      if (after.every((p) => !p.paid && p.toPayee === 0n)) endOrder(db, getOrder(db, o.id)!, "returned", t);
      else {
        updateOrder(db, o.id, { state: "done", doneAt: t }, t);
        setDealStatus(db, o.id, "ended", t);
      }
    }
    return getOrder(db, o.id)!;
  }

  async function syncAll(dealId?: bigint): Promise<void> {
    const list = dealId !== undefined ? [orderByEscrowId(db, dealId)].filter((x): x is Order => !!x) : linkedOpenOrders(db);
    for (const o of list) {
      try {
        await refresh(lapse(o));
      } catch (e) {
        if (!(e instanceof LedgerTampered)) console.log(`[toman] order sync ${o.id}: ${(e as Error).name}`);
      }
    }
  }

  // ------------------------------------------------------------------ routes: the customer

  app.get("/toman/order/terms", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const q = req.query as { direction?: string };
    const direction = q.direction === "buy" ? "buy" : "sell";
    const sarraf = deps.homeOf(who);
    if (!sarraf) return reply.code(422).send({ error: "not a member of a sarraf", code: "not-a-member" });
    const settings = loadTomanSettings(db);
    const t = now();
    const rate = direction === "sell" ? buyRateToman(db, sarraf) : sellRateToman(db, sarraf);
    const left7d = max0(settings.deal.perCustomer7d - customerUsed7d(db, who, t));
    const open = openOrderOf(db, who);
    return {
      sarraf: sarrafLabel(sarraf),
      rate: rate === null ? null : str(rate),
      maxUsdt: str(settings.deal.perDeal < left7d ? settings.deal.perDeal : left7d),
      perDealUsdt: str(settings.deal.perDeal),
      left7dUsdt: str(left7d),
      maxWorkingDays: MAX_WORKING_DAYS,
      name: nameTerms(db, deps, who),
      openOrder: open ? open.id : null,
    };
  });

  app.post("/toman/orders", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (deps.limited(who, reply)) return reply;
    if (!deps.escrow) return reply.code(503).send({ error: "large orders are off: the escrow is not deployed here", code: "no-escrow" });
    if (!key) return reply.code(503).send({ error: "large orders are off: the server has no data key", code: "no-data-key" });
    const b = askBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    const q = b.data;
    const sarraf = deps.homeOf(who);
    if (!sarraf || !deps.isSarraf(sarraf)) return reply.code(422).send({ error: "not a member of a sarraf", code: "not-a-member" });
    for (const a of q.accounts) {
      if (a.card && !luhnOk(a.card)) return reply.code(422).send({ error: "check the card number", code: "card-invalid" });
      if (a.sheba && !shebaOk(a.sheba)) return reply.code(422).send({ error: "check the شبا", code: "sheba-invalid" });
    }
    // A large sale is paid into a شبا (پل, پایا, ساتنا need one); a card beside it allows کارت به کارت.
    if (q.direction === "sell" && (q.accounts.length !== 1 || !q.accounts[0]!.sheba))
      return reply.code(422).send({ error: "a large sale is paid into your شبا: give one", code: "sheba-needed" });
    const accounts: CustomerAccount[] = q.accounts.map((a) => ({ ...(a.sheba ? { sheba: a.sheba } : {}), ...(a.card ? { card: a.card } : {}), holder: a.holder, bank: bankOf(a) }));
    const t = now();
    const settings = loadTomanSettings(db);
    const out = db.transaction(() => {
      if (openOrderOf(db, who)) return { ok: false as const, status: 409, code: "open-order", message: "you have a large order open already" };
      const opened = openDeal(db, { key, settings, homeOf: deps.homeOf, isCertified: deps.isCertified, now: t }, { customer: who, sarraf, usdt: q.usdt, direction: q.direction === "sell" ? "customer-sells" : "customer-buys" });
      if (!opened.ok) return { ok: false as const, status: 422, code: opened.code, message: opened.message, most: opened.most };
      insertOrder(db, key, { id: opened.deal.id, customer: who, sarraf, direction: q.direction, usdt: q.usdt, createdAt: t, accounts });
      return { ok: true as const, id: opened.deal.id };
    })();
    if (!out.ok) return reply.code(out.status).send({ error: out.message, code: out.code, ...(out.most !== undefined ? { mostUsdt: str(out.most) } : {}) });
    return reply.code(201).send({ order: view(getOrder(db, out.id)!, "customer", who) });
  });

  app.get("/toman/orders", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    return { orders: ordersOf(db, who).map(lapse).map((o) => view(o, roleOf(o, who)!, who)) };
  });

  app.get("/toman/orders/:id", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    return view(p.o, p.role, who!);
  });

  app.post("/toman/orders/:id/cancel", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "customer") return reply.code(403).send({ error: "the customer cancels" });
    if ((p.o.state !== "asking" && p.o.state !== "quoted") || p.o.escrowId !== null)
      return reply.code(409).send({ error: "the hawala is in the escrow already: give back the parts instead", code: p.o.state });
    endOrder(db, p.o, "cancelled", now());
    return { order: view(getOrder(db, p.o.id)!, "customer", who!) };
  });

  // ------------------------------------------------------------------ routes: the sarraf

  const sarrafOnly = (p: { role: Who }, reply: FastifyReply) => {
    if (p.role === "sarraf") return false;
    reply.code(403).send({ error: "the sarraf's desk only" });
    return true;
  };

  app.post("/toman/orders/:id/decline", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p || sarrafOnly(p, reply)) return reply;
    if (p.o.state !== "asking" && !(p.o.state === "quoted" && p.o.escrowId === null)) return reply.code(409).send({ error: "nothing to decline", code: p.o.state });
    endOrder(db, p.o, "declined", now());
    return { order: view(getOrder(db, p.o.id)!, "sarraf", who!) };
  });

  /** The suggested (or the sarraf's edited) plan, checked against every limit; the shortfall before any firm price. */
  function plan(o: Order, rate: bigint, workingDays: number, edited?: z.infer<typeof planPart>[]) {
    const settings = loadTomanSettings(db);
    const t = now();
    const finishBy = finishFor(t, workingDays, settings);
    const total = totalToman(o, rate);
    const inp = planInput(o, total, t, finishBy, settings);
    let parts: DayPart[];
    let violations: string[] = [];
    let lateMethods: Method[] = [];
    if (edited) {
      parts = edited.map((w, i) => fromWire(o, w, i, inp.roles));
      for (const w of edited) if (!inp.roles.has(lc(w.rep))) violations.push(`${w.rep}: not one of your representatives who can take this now`);
      violations.push(...planViolationsOverDays(inp.base, inp.days, parts));
      // Arrival by the same rule as the splitter.
      lateMethods = splitOverDays({ ...inp.base, amount: 0n }, inp.days.slice(0, 1)).lateMethods;
      parts = parts.map((x) => ({ ...x, arrivesAt: inp.days[x.day] ? arrivalOf(x.method, inp.days[x.day]!.now, settings) : 0 }));
      for (const x of parts) if (x.arrivesAt > finishBy * 1000) violations.push(`${x.id}: arrives after the promised time`);
    } else {
      const r = splitOverDays(inp.base, inp.days);
      parts = r.parts;
      lateMethods = r.lateMethods;
    }
    const sum = parts.reduce((s, x) => s + x.amount, 0n);
    return { settings, t, finishBy, total, inp, parts, violations, lateMethods, shortfall: max0(total - sum), over: sum > total };
  }

  const arrivalOf = (m: Method, atMs: number, settings: TomanSettings) => arrivalTime(m, atMs, settings.bankLimits.arrival) ?? Number.MAX_SAFE_INTEGER;

  function planView(o: Order, x: ReturnType<typeof plan>, rate: bigint, workingDays: number) {
    return {
      rate: str(rate),
      workingDays,
      finishBy: x.finishBy,
      toman: str(x.total),
      parts: x.parts.map((p) => partWire(p, x.inp.days)),
      shortfall: str(x.shortfall),
      lateMethods: x.lateMethods,
      violations: x.violations,
      tooManyParts: x.parts.length > MAX_ORDER_PARTS,
      days: x.inp.days.map((dd) => Math.floor(dd.now / 1000)),
      candidates: [...x.inp.roles.entries()].map(([rep, role]) => ({
        rep,
        handle: deps.handleOf(rep),
        role,
        accounts: accountsOf(db, rep).map((a) => ({ id: a.id, bank: a.bank, kind: a.kind, pays: a.pays, receives: a.receives, hasNumber: a.hasNumber })),
        capacity: str(
          x.inp.days[0]?.candidates.find((c) => c.id === rep)?.[o.direction === "sell" ? "readyToPay" : "held"] ?? 0n,
        ),
        methods: getRep(db, rep)?.pays ?? [],
      })),
      customerAccounts: o.direction === "sell" ? [CUSTOMER_SHEBA] : x.inp.accounts.map((_a, i) => `c${i}`),
    };
  }

  app.get("/toman/orders/:id/plan", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p || sarrafOnly(p, reply)) return reply;
    if (p.o.state !== "asking" && p.o.state !== "quoted") return reply.code(409).send({ error: "this order has its price", code: p.o.state });
    const q = req.query as { rate?: string; days?: string };
    const rate = q.rate && /^\d{1,12}$/.test(q.rate) ? BigInt(q.rate) : defaultRate(p.o);
    if (!rate || rate <= 0n) return reply.code(422).send({ error: "publish your rates first, or type the firm rate", code: "no-rate" });
    const days = Math.min(MAX_WORKING_DAYS, Math.max(1, Number(q.days) || 1));
    return planView(p.o, plan(p.o, rate, days), rate, days);
  });

  app.post("/toman/orders/:id/quote", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p || sarrafOnly(p, reply)) return reply;
    if (deps.limited(who!, reply)) return reply;
    if (!key || !deps.escrow) return reply.code(503).send({ error: "large orders are off here", code: "no-escrow" });
    const b = quoteBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    // A firm price is firm: once given it is not changed (the customer may be funding it right now).
    if (p.o.state !== "asking") return reply.code(409).send({ error: "this order has its price", code: p.o.state });
    if (b.data.rate <= 0n) return reply.code(400).send({ error: "a positive rate" });
    // Everything below is synchronous: the plan is checked against the figures and written in one block.
    const x = plan(p.o, b.data.rate, b.data.workingDays, b.data.parts);
    const v = planView(p.o, x, b.data.rate, b.data.workingDays);
    if (x.shortfall > 0n) return reply.code(409).send({ error: "not enough toman for a firm price yet", code: "shortfall", missing: str(x.shortfall), plan: v });
    if (x.over) return reply.code(422).send({ error: "the parts add up to more than the order", code: "plan", plan: v });
    if (x.violations.length) return reply.code(422).send({ error: x.violations[0], code: "plan", plan: v });
    if (x.parts.length > MAX_ORDER_PARTS) return reply.code(409).send({ error: `at most ${MAX_ORDER_PARTS} parts`, code: "too-many-parts", plan: v });
    if (b.data.dryRun) return { plan: v };
    const usdts = usdtOfParts(p.o.usdt, x.total, x.parts.map((y) => y.amount));
    if (usdts.some((u) => u <= 0n)) return reply.code(422).send({ error: "a part is too small to carry any hawala", code: "plan", plan: v });
    const t = x.t;
    const rows: NewPart[] = x.parts.map((y, i) => {
      const w = partWire(y, x.inp.days);
      return {
        idx: i,
        rep: w.rep,
        role: y.role,
        method: y.method,
        toman: y.amount,
        usdt: usdts[i]!,
        fromAccount: p.o.direction === "sell" ? w.account : w.customerAccount,
        toAccount: p.o.direction === "sell" ? w.customerAccount : w.account,
        payOn: w.payOn,
        arrivesAt: w.arrivesAt,
        offer: p.o.direction === "sell" ? "offered" : "none",
      };
    });
    db.transaction(() => {
      updateOrder(db, p.o.id, { state: "quoted", rate: b.data.rate, toman: x.total, finishBy: x.finishBy, quotedAt: t, quoteUntil: t + QUOTE_WINDOW_S }, t);
      setPlannedParts(db, getOrder(db, p.o.id)!, rows);
    })();
    return reply.code(201).send({ order: view(getOrder(db, p.o.id)!, "sarraf", who!) });
  });

  app.post("/toman/orders/:id/reassign", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p || sarrafOnly(p, reply)) return reply;
    if (deps.limited(who!, reply)) return reply;
    if (!deps.escrow || p.o.escrowId === null || p.o.escrowBlock === null) return reply.code(409).send({ error: "not in the escrow yet", code: p.o.state });
    const b = reassignBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    if (p.o.state !== "funded" || p.o.direction !== "sell") return reply.code(409).send({ error: "only a large sale's parts are given to others", code: p.o.state });
    const part = getPart(db, p.o.id, b.data.idx);
    if (!part || part.offer !== "declined" || part.closed || part.chain !== "waiting") return reply.code(409).send({ error: "that part was not declined", code: "not-declined" });
    // Read the escrow first: the plan below must start from the parts as they are on chain.
    let count: number;
    try {
      count = deps.escrow.partCount ? await deps.escrow.partCount(p.o.escrowId) : partsOfOrder(db, p.o.id).length;
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    const rows = partsOfOrder(db, p.o.id);
    const before = getPending(db, p.o.id);
    if (before && before.count === rows.length && count >= rows.length) {
      // A reassignment half sent: what the escrow does not show yet, never a call again (another split would split more).
      let chain: PartNow[];
      try {
        chain = await deps.escrow.partsOf(p.o.escrowId, count, p.o.escrowBlock);
      } catch {
        return reply.code(503).send({ error: "the chain could not be read; try again" });
      }
      const calls = remainingCalls(before, chain);
      if (calls.length || count !== rows.length)
        return {
          calls,
          resumed: true,
          parts: before.parts.map((x) => ({ idx: x.idx, rep: x.rep, handle: x.rep ? deps.handleOf(x.rep) : null, usdt: x.usdt, toman: x.part?.toman ?? null, method: x.part?.method ?? null })),
        };
    }
    if (count !== rows.length) return reply.code(409).send({ error: "the escrow and the order are out of step: sync first", code: "out-of-step" });
    if (isLate(db, p.o.id) && !b.data.giveBack) return reply.code(409).send({ error: "this hawala came after the price lapsed: give it back", code: "late" });
    const settings = loadTomanSettings(db);
    const t = now();
    const promisedBy = Math.min(p.o.finishBy ?? t, p.o.payBy ?? t);
    const id = String(p.o.escrowId);
    const idx = String(part.idx);
    let pend: Pending;
    if (b.data.giveBack) {
      // Nobody can pay it: back to the customer (an unassigned part may be returned by the sarraf).
      pend = { at: t, count, parts: [{ idx: part.idx, rep: null, usdt: str(part.usdt) }], calls: [{ fn: "assignPayer", args: [id, idx, ZERO] }, { fn: "returnToOwner", args: [id, idx] }] };
    } else {
      const inp = planInput(p.o, part.toman, t, promisedBy, settings, new Set(part.declinedBy));
      const r = splitOverDays(inp.base, inp.days);
      if (r.shortfall > 0n) return reply.code(409).send({ error: "nobody can pay this part now", code: "shortfall", missing: str(r.shortfall) });
      if (count + r.parts.length - 1 > MAX_ORDER_PARTS) return reply.code(409).send({ error: `at most ${MAX_ORDER_PARTS} parts`, code: "too-many-parts" });
      const usdts = usdtOfParts(part.usdt, part.toman, r.parts.map((y) => y.amount));
      if (usdts.some((u) => u <= 0n)) return reply.code(409).send({ error: "a part is too small to carry any hawala", code: "plan" });
      const ids = r.parts.map((_y, i) => (i === 0 ? part.idx : count + i - 1));
      const calls: Pending["calls"] = [];
      if (r.parts.length > 1) {
        calls.push({ fn: "assignPayer", args: [id, idx, ZERO] });
        for (let i = 1; i < r.parts.length; i++) calls.push({ fn: "splitPart", args: [id, idx, str(usdts[i]!)] });
      }
      r.parts.forEach((y, i) => calls.push({ fn: "assignPayer", args: [id, String(ids[i]), y.from.owner] }));
      pend = {
        at: t,
        count,
        calls,
        parts: r.parts.map((y, i) => {
          const w = partWire(y, inp.days);
          return {
            idx: ids[i]!,
            rep: w.rep,
            usdt: str(usdts[i]!),
            part: { rep: w.rep, role: y.role, method: y.method, toman: w.toman, fromAccount: w.account, toAccount: w.customerAccount, payOn: w.payOn, arrivesAt: w.arrivesAt, declinedBy: part.declinedBy },
          };
        }),
      };
    }
    setPending(db, p.o.id, pend);
    return {
      calls: pend.calls,
      parts: pend.parts.map((x) => ({ idx: x.idx, rep: x.rep, handle: x.rep ? deps.handleOf(x.rep) : null, usdt: x.usdt, toman: x.part?.toman ?? null, method: x.part?.method ?? null })),
    };
  });

  // ------------------------------------------------------------------ routes: both sides of a part

  app.post("/toman/orders/:id/sync", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (deps.limited(who!, reply)) return reply;
    const b = syncBody.safeParse(req.body ?? {});
    if (!b.success) return bad(reply, b.error);
    let o = p.o;
    try {
      if (b.data.txHash && o.escrowId === null) {
        const funder: Who = o.direction === "sell" ? "customer" : "sarraf";
        if (p.role !== funder) return reply.code(403).send({ error: o.direction === "sell" ? "the customer's funding links a large sale" : "the sarraf's funding links a large purchase" });
        const err = await link(o, b.data.txHash as Hex);
        if (err) return reply.code(409).send({ error: err, code: "not-linked" });
        o = getOrder(db, o.id)!;
      }
      o = await refresh(lapse(o));
    } catch (e) {
      if (e instanceof LedgerTampered) return reply.code(409).send({ error: "a representative's records do not verify" });
      console.log(`[toman] order sync: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    return { order: view(o, p.role, who!) };
  });

  /** The part `idx` of an order `who` takes part in, or a reply. */
  function partOf(o: Order, idxParam: string, reply: FastifyReply): OrderPart | null {
    const idx = Number(idxParam);
    const part = Number.isInteger(idx) && idx >= 0 ? getPart(db, o.id, idx) : undefined;
    if (!part) {
      reply.code(404).send({ error: "no such part" });
      return null;
    }
    return part;
  }

  app.post("/toman/orders/:id/parts/:p/answer", async (req, reply) => {
    const who = deps.reader(req);
    const { id, p: ix } = req.params as { id: string; p: string };
    const p = party(id, who, reply);
    if (!p) return reply;
    const part = partOf(p.o, ix, reply);
    if (!part) return reply;
    if (part.rep !== who) return reply.code(403).send({ error: "the part's representative answers" });
    const b = answerBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    if (b.data.accept && getRep(db, who!)?.paused) return reply.code(409).send({ error: "you are paused by your sarraf", code: "representative-paused" });
    if (p.o.state !== "funded" || part.offer !== "offered" || part.closed || part.chain !== "waiting")
      return reply.code(409).send({ error: part.offer === "declined" ? "the 30 minutes have passed" : "nothing to answer", code: part.offer === "declined" ? "expired" : "nothing" });
    if (b.data.accept) updatePart(db, p.o.id, part.idx, { offer: "accepted", answerBy: null });
    else updatePart(db, p.o.id, part.idx, { offer: "declined", answerBy: null, declinedBy: [...new Set([...part.declinedBy, part.rep])] });
    return { order: view(getOrder(db, p.o.id)!, "representative", who!) };
  });

  /** The side that pays the part's toman: its representative (flow 3, once it accepted) or the customer (flow 4). */
  const isPayer = (o: Order, part: OrderPart, who: string) =>
    o.direction === "sell" ? part.rep === who && part.offer === "accepted" : o.customer === who && part.offer !== "declined" && !isLate(db, o.id);

  app.get("/toman/orders/:id/parts/:p/pay-to", async (req, reply) => {
    const who = deps.reader(req);
    const { id, p: ix } = req.params as { id: string; p: string };
    const p = party(id, who, reply);
    if (!p) return reply;
    const part = partOf(p.o, ix, reply);
    if (!part) return reply;
    if (!key) return reply.code(503).send({ error: "toman cards are off: the server has no data key" });
    // Released only to the one who pays this part, only while it waits for the payment.
    if (!isPayer(p.o, part, who!) || p.o.state !== "funded" || part.chain !== "waiting" || part.closed) return reply.code(404).send({ error: "no account to show" });
    // Never once the escrow's time has run out (a payment then could not be marked sent), nor on a late order.
    if ((p.o.payBy !== null && now() >= p.o.payBy) || isLate(db, p.o.id)) return reply.code(404).send({ error: "no account to show" });
    reply.header("cache-control", "no-store");
    const card = part.method === "card";
    if (p.o.direction === "sell") {
      const a = (orderAccounts(db, key, p.o.id) ?? [])[0];
      if (!a || (card ? !a.card : !a.sheba)) return reply.code(404).send({ error: "no account to show" });
      return { method: part.method, holder: a.holder, ...(card ? { card: a.card } : { sheba: a.sheba }), bank: a.bank, toman: str(part.toman), rial: str(part.toman * 10n) };
    }
    const n = accountNumber(db, key, part.toAccount);
    const acct = accountsOf(db, part.rep, true).find((a) => a.id === part.toAccount);
    if (!n || (card ? !n.card : !n.sheba)) return reply.code(404).send({ error: "no account to show" });
    return { method: part.method, holder: n.holder, ...(card ? { card: n.card } : { sheba: n.sheba }), bank: acct?.bank ?? null, toman: str(part.toman), rial: str(part.toman * 10n) };
  });

  app.post("/toman/orders/:id/parts/:p/receipt", async (req, reply) => {
    const who = deps.reader(req);
    const { id, p: ix } = req.params as { id: string; p: string };
    const p = party(id, who, reply);
    if (!p) return reply;
    const part = partOf(p.o, ix, reply);
    if (!part) return reply;
    if (!isPayer(p.o, part, who!)) return reply.code(403).send({ error: "the part's payer attaches the receipt" });
    if (deps.limited(who!, reply)) return reply;
    if (!key || !deps.escrow) return reply.code(503).send({ error: "toman receipts are off here" });
    if (p.o.state !== "funded" || p.o.escrowId === null || part.chain !== "waiting" || part.closed)
      return reply.code(409).send({ error: "this part is not waiting for a payment", code: part.chain });
    if (p.o.payBy !== null && now() >= p.o.payBy) return reply.code(409).send({ error: "the finish time has passed", code: "too-late" });
    const b = receiptBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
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
    const r = storePartReceipt(db, key, p.o.id, part.idx, { mime: img.mime, bytes: img.bytes, code, codeLabel: b.data.codeLabel }, now());
    if (!r.ok) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
    return { receiptHash: r.receiptHash, codeHash: r.codeHash, dealId: str(p.o.escrowId), partId: part.idx };
  });

  app.get("/toman/orders/:id/parts/:p/receipt", async (req, reply) => {
    const who = deps.reader(req);
    const { id, p: ix } = req.params as { id: string; p: string };
    const p = party(id, who, reply);
    if (!p) return reply;
    const part = partOf(p.o, ix, reply);
    if (!part) return reply;
    if (p.role === "representative" && part.rep !== who) return reply.code(404).send({ error: "no receipt" });
    if (!key) return reply.code(503).send({ error: "toman receipts are off here" });
    const img = partReceiptImage(db, key, p.o.id, part.idx);
    if (!img) return reply.code(404).send({ error: "no receipt" });
    reply.header("cache-control", "private, no-store").header("content-type", img.mime);
    return reply.send(img.bytes);
  });

  app.post("/toman/orders/:id/parts/:p/received", async (req, reply) => {
    const who = deps.reader(req);
    const { id, p: ix } = req.params as { id: string; p: string };
    const p = party(id, who, reply);
    if (!p) return reply;
    const part = partOf(p.o, ix, reply);
    if (!part) return reply;
    if (p.o.direction !== "buy" || part.rep !== who) return reply.code(403).send({ error: "the representative who received the part confirms it" });
    if (p.o.state !== "funded" || p.o.escrowId === null || part.closed || part.chain === "confirmed")
      return reply.code(409).send({ error: "nothing to confirm on this part", code: part.chain });
    const b = receivedBody.safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    // The account that paid must be in the customer's checked name: the representative checks it in its bank.
    if (!b.data.nameMatches) return reply.code(422).send({ error: "check that the name on the transfer is the customer's checked name", code: "name-not-matched" });
    return { dealId: str(p.o.escrowId), partId: part.idx };
  });

  return { syncAll, scanFlow, known: (dealId: bigint) => !!orderByEscrowId(db, dealId) };
}

