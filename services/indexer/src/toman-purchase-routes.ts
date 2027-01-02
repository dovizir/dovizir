/**
 * Flow 2, a customer buys hawala at a representative, paid by کارتخوان, bank
 * transfer or cash: the routes. toman-purchases.ts keeps the records,
 * toman-store.ts the rules shared with the other flows, toman-escrow-chain.ts
 * reads the escrow (the representative's float).
 *
 *   GET  /toman/purchase/terms         rate, ways, most, names before anything is asked
 *   POST /toman/purchases              the request: after scanning the shop's QR, or a code to show
 *   POST /toman/purchases/claim        the representative scanned the customer's code
 *   GET  /toman/purchases              every purchase I am a party to
 *   GET  /toman/purchases/:id          one purchase, as my side sees it
 *   POST /toman/purchases/:id/answer   the representative turns a request down
 *   POST /toman/purchases/:id/cancel   the customer, before the hawala is held
 *   POST /toman/purchases/:id/sync     re-read the escrow (and link the representative's hold)
 *   POST /toman/purchases/:id/paid     the customer's "I paid" + receipt → the hashes for markSent
 *   POST /toman/purchases/:id/received the representative's "Toman received" (+ کارتخوان receipt)
 *   POST /toman/purchases/:id/sent-back the representative says a transfer from another name went back: its receipt and
 *                                       کد پیگیری. Only its word: the customer can still say "I paid", and then judges can decide
 *   GET  /toman/purchases/:id/receipt/:by   a receipt image, to the parties
 *
 * The four rules, here: the customer never pays another customer (only the
 * representative's accounts); a receipt is evidence, the representative's
 * confirmation moves the hawala (and by confirming they take on the debt);
 * a card or account that pays must be in the customer's checked name (the
 * representative ticks that it is; a transfer from another name is sent back);
 * no purchase before the customer's own sarraf checked their name.
 *
 * Members and shops never see an address or a transaction. The one exception
 * is `hold`, the call the representative's own app sends (openFromFloat's
 * encoded arguments), which the screens never show.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { encodeFunctionData } from "viem";
import { tomanEscrowAbi, type Hex } from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { DataKey } from "./toman-crypto.js";
import { getIndicativeRate, rialRateToToman } from "./ramp-store.js";
import { loadTomanSettings, type TomanSettings } from "./toman-settings.js";
import {
  accountsOf,
  checkedName,
  checkTomanDeal,
  customerUsed7d,
  figuresOf,
  getRep,
  LedgerTampered,
  customerRefusal,
  nameTerms,
  NAME_RE_BAD,
  noteUnconfirmed,
  openDeal,
  posUsable,
  setDealStatus,
  type Deployment,
  type Figures,
  type Rep,
} from "./toman-store.js";
import type { EscrowChain, OnLinked } from "./toman-escrow-chain.js";
import { SCAN_OVERLAP } from "./toman-scan.js";
import type { TomanAnswers } from "./toman-answers.js";
import { codeFromScan, normalizeCode, parseImage, repOfCode, usdtForToman } from "./toman-sales.js";
import {
  adoptFloatDeal,
  unheldRequests,
  untouched,
  completePurchase,
  floatScanCursor,
  setFloatScanCursor,
  endPurchase,
  floatPromised,
  floatTranches,
  getPurchase,
  incomingToman,
  insertPurchase,
  linkedOpenPurchases,
  newPickup,
  pickupFromScan,
  posToday,
  purchaseByEscrowId,
  purchaseByPickup,
  purchaseReceiptCode,
  purchaseReceiptImage,
  purchaseReceipts,
  purchasesOf,
  storePurchaseReceipt,
  tomanToPay,
  updatePurchase,
  type Purchase,
  type PurchaseWay,
  type ReceiptBy,
} from "./toman-purchases.js";
import { methodLimit } from "./toman-sale-routes.js";

export interface TomanPurchaseDeps {
  db: DB;
  d: Deployment;
  key: DataKey | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  homeOf: (account: string) => string | undefined;
  isCertified: (sarraf: string) => boolean;
  sarrafName: (sarraf: string) => string | null;
  handleOf: (account: string) => string | null;
  escrow: EscrowChain | null;
  now: () => number;
  limited: (who: string, reply: FastifyReply) => boolean;
  answers?: TomanAnswers;
  onLinked?: OnLinked;
  /** First block to look for float deals in when nothing was scanned yet (the deployment's start block). */
  floatScanFrom?: bigint;
}

/** A late link failed its checks: thrown inside the transaction so that it rolls back. */
class LinkLapsed extends Error {}

type Role = "customer" | "representative" | "sarraf";
const ZERO_HASH = `0x${"0".repeat(64)}`;
const str = (x: bigint) => x.toString();
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max0 = (a: bigint) => (a > 0n ? a : 0n);

const usdtStr = z.string().regex(/^\d{1,15}$/, "USDT base units, digits only").transform(BigInt);
const label = z
  .string()
  .min(1)
  .max(30)
  .refine((s) => !NAME_RE_BAD.test(s), "label has control characters");
const createBody = z
  .object({
    rep: z.string().max(400).optional(),
    usdt: usdtStr,
    way: z.enum(["pos", "transfer", "cash"]),
    transferBy: z.enum(["card", "pol"]).optional(),
  })
  .strict()
  .refine((b) => (b.way === "transfer") === !!b.transferBy, "a transfer says how it is sent (card or pol); other ways do not");
const claimBody = z.object({ code: z.string().max(400) }).strict();
const answerBody = z.object({ accept: z.literal(false) }).strict();
const syncBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() }).strict();
const receiptFields = {
  image: z.string().max(4_300_000).optional(),
  code: z.string().min(1).max(60).optional(),
  codeLabel: label.optional(),
};
const paidBody = z.object(receiptFields).strict();
const receivedBody = z.object({ ...receiptFields, nameMatches: z.boolean().optional() }).strict();
const backBody = z.object({ image: z.string().max(5_000_000).optional(), code: z.string().min(1).max(60), codeLabel: label }).strict();

/** The sarraf's published sell rate (what a customer pays per USDT), toman; null if none. */
export function sellRateToman(db: DB, sarraf: string): bigint | null {
  const r = getIndicativeRate(db, sarraf, "IRR");
  if (!r) return null;
  const v = rialRateToToman(r.sellRate);
  return v > 0n ? v : null;
}

/** The ways this representative receives toman now: کارتخوان only once its risks were accepted. */
export const waysOf = (r: Rep): PurchaseWay[] => (["pos", "transfer", "cash"] as const).filter((w) => (w === "pos" ? posUsable(r) : r.receives.includes(w)));

type Refusal = { ok: false; status: number; code: string; message: string; mostUsdt?: bigint };
type Bound = { ok: true; rate: bigint; toman: bigint; account: string; trancheId: bigint };
type Floats = { trancheId: bigint; amount: bigint }[];

export function registerTomanPurchaseRoutes(app: FastifyInstance, deps: TomanPurchaseDeps) {
  const { db, d, key, now } = deps;
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };
  const sarrafLabel = (sarraf: string) => ({ name: deps.sarrafName(sarraf), handle: deps.handleOf(sarraf) });
  const roleOf = (p: Purchase, who: string): Role | null =>
    who === p.customer ? "customer" : p.rep && who === p.rep ? "representative" : p.sarraf && who === p.sarraf ? "sarraf" : null;
  const refuse = (reply: FastifyReply, r: Refusal) =>
    reply.code(r.status).send({ error: r.message, code: r.code, ...(r.mostUsdt !== undefined ? { mostUsdt: str(max0(r.mostUsdt)) } : {}) });

  /** A request nobody held in time ends; nothing was locked. */
  const lapse = (p: Purchase): Purchase => {
    if (p.state === "requested" && p.answerBy !== null && now() > p.answerBy) {
      endPurchase(db, p, "expired", now());
      return getPurchase(db, p.id)!;
    }
    return p;
  };

  /** The float the sarraf set aside for `rep`, by tranche, read now (before the synchronous checks). */
  async function floatsFor(r: Rep): Promise<Floats> {
    if (!deps.escrow) return [];
    const out: Floats = [];
    for (const t of floatTranches(db, r.sarraf, r.rep)) out.push({ trancheId: t, amount: await deps.escrow.floatOf(r.sarraf, r.rep, t) });
    return out;
  }

  /** The representative's account the toman goes into: a receiving one (پل: fewer than five today), cash into a paying one. */
  function pickAccount(r: Rep, f: Figures, way: PurchaseWay, transferBy: "card" | "pol" | null, settings: TomanSettings): string | null {
    const live = accountsOf(db, r.rep);
    const ordered = [...live].sort((a, b) => Number(b.pays) - Number(a.pays));
    if (way === "cash") return (ordered.find((a) => a.pays && a.receives) ?? ordered.find((a) => a.pays) ?? ordered[0])?.id ?? null;
    const cap = transferBy ? settings.bankLimits.methods[transferBy].maxReceivedPerDay : null;
    const ok = ordered.filter((a) => {
      if (!a.receives) return false;
      if (transferBy === "card" && !a.hasCard) return false;
      if (cap === null || !transferBy) return true;
      return (f.accounts.find((x) => x.id === a.id)?.receivedTodayBy[transferBy] ?? 0) < cap;
    });
    return ok[0]?.id ?? null;
  }

  /**
   * Every rule before a request is bound to a representative, synchronously (no
   * await between these checks and the write that follows): the one deal check,
   * the shop is open and can still receive toman (its accounts can send it on,
   * the sarraf's ceiling), a receiving account, the customer's کارتخوان day and
   * transfer limits, and enough hawala set aside that is not promised already.
   */
  function bind(r: Rep, customer: string, usdt: bigint, way: PurchaseWay, transferBy: "card" | "pol" | null, floats: Floats, except?: string): Bound | Refusal {
    const t = now();
    if (r.rep === customer) return { ok: false, status: 422, code: "own", message: "a representative does not sell to itself" };
    if (!waysOf(r).includes(way)) return { ok: false, status: 422, code: "way-not-offered", message: "this representative does not take toman that way" };
    const rate = sellRateToman(db, r.sarraf);
    if (!rate) return { ok: false, status: 422, code: "no-rate", message: "the sarraf has no published rate" };
    const toman = tomanToPay(usdt, rate);
    if (toman <= 0n) return { ok: false, status: 400, code: "too-small", message: "amount too small" };
    const settings = loadTomanSettings(db);
    const check = checkTomanDeal(db, { key, settings, homeOf: deps.homeOf, isCertified: deps.isCertified, now: t }, { customer, sarraf: r.sarraf, rep: r.rep, usdt, direction: "customer-buys" });
    if (!check.ok) return { ok: false, status: 422, code: check.code, message: check.message, ...(check.most !== undefined ? { mostUsdt: check.most } : {}) };
    if (!r.open || r.paused) return { ok: false, status: 409, code: "closed", message: "this representative is closed now", mostUsdt: 0n };
    let f: Figures;
    try {
      f = figuresOf(db, r.rep, settings, d, t)!;
    } catch (e) {
      if (e instanceof LedgerTampered) return { ok: false, status: 409, code: "closed", message: "this representative's records do not verify", mostUsdt: 0n };
      throw e;
    }
    if (f.stopReceiving) return { ok: false, status: 409, code: "cannot-receive", message: "this representative cannot take in more toman now", mostUsdt: 0n };
    const room = f.receiveRoom - incomingToman(db, r.rep, t, except);
    if (toman > room) return { ok: false, status: 409, code: "cannot-receive", message: "this representative cannot take in that much toman now", mostUsdt: usdtForToman(max0(room), rate) };
    const account = pickAccount(r, f, way, transferBy, settings);
    if (!account) return { ok: false, status: 409, code: "no-account", message: "this representative has no account that can receive this now", mostUsdt: 0n };
    if (way === "pos") {
      const left = settings.posCustomerDay - posToday(db, settings, customer, t, except);
      if (toman > left) return { ok: false, status: 422, code: "pos-day", message: "above what a customer may pay by کارتخوان today", mostUsdt: usdtForToman(max0(left), rate) };
    }
    if (way === "transfer" && transferBy) {
      const lim = methodLimit(settings, transferBy);
      if (toman > lim) return { ok: false, status: 422, code: "transfer-limit", message: "above one transfer's bank limit", mostUsdt: usdtForToman(lim, rate) };
    }
    // The contract pays a sarraf's own hawala only to its members: another sarraf's member needs another tranche.
    const own = BigInt(r.sarraf);
    const member = deps.homeOf(customer) === r.sarraf;
    let best: { trancheId: bigint; left: bigint } | null = null;
    for (const fl of floats) {
      if (fl.trancheId === own && !member) continue;
      const left = fl.amount - floatPromised(db, r.rep, fl.trancheId, t, except);
      if (!best || left > best.left) best = { trancheId: fl.trancheId, left };
    }
    if (!best || best.left < usdt) return { ok: false, status: 409, code: "float", message: "not enough hawala set aside here", mostUsdt: best?.left ?? 0n };
    return { ok: true, rate, toman, account, trancheId: best.trancheId };
  }

  const holdCall = (p: Purchase) =>
    encodeFunctionData({
      abi: tomanEscrowAbi,
      functionName: "openFromFloat",
      args: [p.sarraf as Hex, p.trancheId!, p.usdt, p.customer as Hex, p.way === "cash"],
    });

  const view = (p: Purchase, role: Role) => {
    const r = p.rep ? getRep(db, p.rep) : undefined;
    const acct = p.rep && p.account ? accountsOf(db, p.rep, true).find((a) => a.id === p.account) : undefined;
    const all = purchaseReceipts(db, p.id);
    const returned = all.find((x) => x.by === "back");
    const receipts = all
      .filter((x) => x.by !== "back")
      .map((x) => ({ by: x.by, hasImage: x.hasImage, codeLabel: x.codeLabel, code: x.codeLabel ? (purchaseReceiptCode(db, key, p.id, x.by) ?? "") : null }));
    const back = p.back ? { at: p.back.at, hasImage: !!returned?.hasImage, codeLabel: returned?.codeLabel ?? null, code: purchaseReceiptCode(db, key, p.id, "back") } : null;
    const base = {
      id: p.id,
      role,
      state: p.state,
      way: p.way,
      transferBy: p.transferBy,
      usdt: str(p.usdt),
      toman: str(p.toman),
      rate: str(p.rate),
      createdAt: p.createdAt,
      answerBy: p.state === "requested" ? p.answerBy : null,
      payBy: p.payBy,
      paidAt: p.paidAt,
      doneAt: p.doneAt,
      sarraf: p.sarraf ? sarrafLabel(p.sarraf) : null,
      representative: p.rep ? { handle: deps.handleOf(p.rep), kind: r?.kind ?? "shop" } : null,
      account: acct ? { bank: acct.bank, kind: acct.kind } : null,
      receipts,
      sentBack: back,
      escrow: p.escrowId === null ? null : { dealId: str(p.escrowId), part: p.partState ?? "waiting" },
      silence: p.state !== "done" && p.escrowId !== null ? (deps.answers?.open(p.escrowId, 0) ?? null) : null,
      ...(p.adopted && role !== "customer" ? { unrequested: true } : {}),
    };
    if (role === "customer") return { ...base, usuallyAnswers: p.rep && (p.state === "held" || p.state === "sent") ? (deps.answers?.speed(p.rep) ?? null) : null, ...(p.state === "requested" && !p.rep && p.pickup ? { pickup: p.pickup } : {}) };
    const n = checkedName(db, key, p.customer, deps.homeOf(p.customer));
    const hold = role === "representative" && p.state === "requested" && deps.escrow && p.trancheId !== null && (p.answerBy ?? 0) >= now();
    return {
      ...base,
      customer: {
        handle: deps.handleOf(p.customer),
        checkedName: n && { name: n.name, by: sarrafLabel(n.sarraf), method: n.method, checkedAt: n.checkedAt },
      },
      ...(hold ? { hold: { escrow: deps.escrow!.address, data: holdCall(p) } } : {}),
    };
  };

  const party = (id: string, who: string | null, reply: FastifyReply): { p: Purchase; role: Role } | null => {
    if (!who) {
      reply.code(401).send(unauth);
      return null;
    }
    const p0 = getPurchase(db, id);
    const role = p0 ? roleOf(p0, who) : null;
    if (!p0 || !role) {
      reply.code(404).send({ error: "no such purchase" });
      return null;
    }
    return { p: lapse(p0), role };
  };

  // ------------------------------------------------------------------ the escrow

  /** Link the representative's hold (openFromFloat) to the purchase, from the transaction's own events. */
  async function link(p: Purchase, txHash: Hex): Promise<string | null> {
    if (!deps.escrow) return "the toman escrow is not deployed here";
    const deals = await deps.escrow.fundedIn(txHash);
    const hit = deals.find(
      (x) =>
        x.customerPays &&
        // Held as cash, silence never releases: only for a purchase the customer asked to pay in cash.
        (x.cash === undefined || x.cash === (p.way === "cash")) &&
        x.owner === p.sarraf &&
        x.sarraf === p.sarraf &&
        x.customer === p.customer &&
        x.floatRep === p.rep &&
        x.amount === p.usdt &&
        x.parts.length === 1 &&
        x.parts[0]!.who === p.rep &&
        x.parts[0]!.amount === p.usdt,
    );
    if (!hit) return "that transaction did not hold this purchase's hawala";
    const fresh = getPurchase(db, p.id)!;
    if (fresh.escrowId !== null) return fresh.escrowId === hit.dealId ? null : "this purchase is already linked";
    // A hold that landed just after the request lapsed is still this purchase: show it as held.
    if (fresh.state !== "requested" && !(fresh.state === "expired" && fresh.escrowId === null && fresh.rep)) return "this purchase is not waiting for the hawala";
    const other = purchaseByEscrowId(db, hit.dealId);
    if (other && !untouched(db, other)) return "that escrow deal belongs to another purchase";
    const t = now();
    const takeOver = db.transaction((): void => {
      // A hold the server already recorded on its own (seen on chain before this link): this purchase takes it over.
      if (other?.adopted) db.prepare("DELETE FROM toman_purchases WHERE id = ? AND adopted = 1 AND ledger_done = 0").run(other.id);
      if (fresh.state === "expired") {
        // The lapse released the customer's 7 days, the receive room and the float to others: check them all again.
        const r = getRep(db, fresh.rep!);
        const floats = [{ trancheId: hit.trancheId, amount: hit.amount + floatPromised(db, fresh.rep!, hit.trancheId, t, fresh.id) }];
        const b = r ? bind(r, fresh.customer, fresh.usdt, fresh.way, fresh.transferBy, floats, fresh.id) : null;
        // Thrown, not returned: the server's own record of the hold (deleted above) must come back.
        if (!b || !b.ok) throw new LinkLapsed();
      }
      updatePurchase(
        db,
        fresh.id,
        {
          escrowId: hit.dealId,
          escrowBlock: hit.block,
          trancheId: hit.trancheId,
          partState: "waiting",
          payBy: t + Math.max(0, hit.payBy - Math.max(hit.blockTime, hit.headTime ?? hit.blockTime)),
          state: "held",
          answerBy: null,
          doneAt: null,
        },
        t,
      );
      setDealStatus(db, fresh.id, "open", t);
    });
    try {
      takeOver();
    } catch (e) {
      if (e instanceof LinkLapsed) return "lapsed";
      throw e;
    }
    deps.onLinked?.(hit.dealId, 1);
    return null;
  }

  async function refresh(p: Purchase): Promise<Purchase> {
    if (!deps.escrow || p.escrowId === null || p.escrowBlock === null) return p;
    if (p.state === "done" || p.state === "returned") return p;
    const [part] = await deps.escrow.partsOf(p.escrowId, 1, p.escrowBlock);
    if (!part) return p;
    const fresh = getPurchase(db, p.id)!;
    if (fresh.state === "done" || fresh.state === "returned") return fresh;
    const t = now();
    const shown = part.paid ? "confirmed" : part.state;
    if (part.state === "waiting") updatePurchase(db, p.id, { state: "held", partState: shown }, t);
    else if (part.state === "sent") updatePurchase(db, p.id, { state: "sent", partState: shown, paidAt: fresh.paidAt ?? t }, t);
    else if (part.state === "disputed" || part.state === "undecided" || part.state === "confirmed") {
      updatePurchase(db, p.id, { state: "disputed", partState: shown }, t);
      setDealStatus(db, p.id, "disputed", t);
    } else {
      updatePurchase(db, p.id, { partState: shown }, t);
      if (part.bySilence && fresh.rep) noteUnconfirmed(db, fresh.rep, `purchase:${p.id}`);
      if (part.paid) completePurchase(db, d, loadTomanSettings(db), getPurchase(db, p.id)!, t);
      else if (part.toPayee === 0n) endPurchase(db, getPurchase(db, p.id)!, fresh.paidAt === null && fresh.payBy !== null && t >= fresh.payBy ? "expired" : "returned", t);
      else {
        // Divided by a judge or both sides: the customer got part of the hawala, so the toman for that
        // part is the sarraf's now. Booked at once (stage 5's dispute screens may correct it).
        const cur = getPurchase(db, p.id)!;
        completePurchase(db, d, loadTomanSettings(db), { ...cur, usdt: part.toPayee, toman: tomanToPay(part.toPayee, cur.rate) }, t);
      }
    }
    return getPurchase(db, p.id)!;
  }

  /** Record every float deal on chain that no request linked, so none escapes the ledger. */
  async function scanFloatDeals(): Promise<void> {
    if (!deps.escrow) return;
    const first = deps.floatScanFrom ?? 0n;
    let from = floatScanCursor(db) ?? first;
    // Nodes behind one address can be some blocks apart: the newest blocks are read again.
    from = from > first + SCAN_OVERLAP ? from - SCAN_OVERLAP : first;
    for (let i = 0; i < 20; i++) {
      const { deals, next } = await deps.escrow.floatDealsFrom(from);
      for (const x of deals) {
        if (purchaseByEscrowId(db, x.dealId)) continue;
        const rep = getRep(db, x.floatRep);
        if (!rep || rep.sarraf !== x.sarraf || !x.txHash) continue;
        // The hold of a request whose report was lost: linked to it, if only one request fits.
        const asked = unheldRequests(db, x, now() - Math.max(0, (x.headTime ?? x.blockTime) - x.blockTime));
        if (asked.length !== 1) continue;
        // Not linked (an error, or the request no longer fits): recorded on its own below; a report can still take it over.
        await link(lapse(asked[0]!), x.txHash).catch(() => null);
      }
      const t = now();
      db.transaction(() => {
        for (const x of deals) {
          if (purchaseByEscrowId(db, x.dealId)) continue;
          const r = getRep(db, x.floatRep);
          if (!r || r.sarraf !== x.sarraf) continue;
          const rate = sellRateToman(db, x.sarraf) ?? 0n;
          const acct = accountsOf(db, r.rep);
          const account = (acct.find((a) => a.pays && a.receives) ?? acct.find((a) => a.pays) ?? acct[0])?.id ?? null;
          const id = adoptFloatDeal(db, { ...x, payBy: t + Math.max(0, x.payBy - Math.max(x.blockTime, x.headTime ?? 0)) }, rate, account, t);
          if (!id) continue;
          console.warn(`[toman] float deal ${x.dealId} held by a representative without a request: recorded as ${id}`);
          deps.onLinked?.(x.dealId, 1);
        }
        setFloatScanCursor(db, next);
      })();
      if (next === from) break;
      from = next;
      if (!deals.length && i > 0) break;
    }
  }

  async function syncAll(dealId?: bigint): Promise<void> {
    if (dealId === undefined)
      try {
        await scanFloatDeals();
      } catch (e) {
        console.log(`[toman] float scan: ${(e as Error).message.split("\n")[0]?.slice(0, 120)}`);
      }
    const list = dealId !== undefined ? [purchaseByEscrowId(db, dealId)].filter((x): x is Purchase => !!x) : linkedOpenPurchases(db);
    for (const p of list) {
      try {
        await refresh(p);
      } catch (e) {
        if (!(e instanceof LedgerTampered)) console.log(`[toman] purchase sync ${p.id}: ${(e as Error).name}`);
      }
    }
  }

  /** An image and/or a tracking code from a body; null + a reply when it is not acceptable. */
  function evidence(b: { image?: string; code?: string; codeLabel?: string }, reply: FastifyReply): { image?: { mime: string; bytes: Buffer }; code?: string; codeLabel?: string } | null {
    const out: { image?: { mime: string; bytes: Buffer }; code?: string; codeLabel?: string } = {};
    if (b.image) {
      const img = parseImage(b.image);
      if (!img) {
        reply.code(400).send({ error: "attach the receipt as a png, jpeg or webp image, at most 3 MB" });
        return null;
      }
      out.image = img;
    }
    if (b.code) {
      const code = normalizeCode(b.code);
      if (!/^[0-9A-Z]{3,40}$/.test(code)) {
        reply.code(400).send({ error: "the tracking number: 3 to 40 digits or letters" });
        return null;
      }
      if (!b.codeLabel) {
        reply.code(400).send({ error: "say what the receipt calls the number (codeLabel)" });
        return null;
      }
      out.code = code;
      out.codeLabel = b.codeLabel;
    }
    return out;
  }

  // ------------------------------------------------------------------ routes

  app.get("/toman/purchase/terms", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const q = req.query as { rep?: string; way?: string; by?: string };
    const way: PurchaseWay = q.way === "pos" || q.way === "transfer" ? q.way : "cash";
    const by = way === "transfer" ? (q.by === "pol" ? "pol" : "card") : null;
    let r: Rep | undefined;
    if (q.rep) {
      const code = codeFromScan(String(q.rep));
      const rep = code ? repOfCode(db, code) : undefined;
      r = rep ? getRep(db, rep) : undefined;
      if (!r) return reply.code(404).send({ error: "no such representative", code: "no-such-representative" });
    }
    const home = deps.homeOf(who);
    const sarraf = r?.sarraf ?? home;
    if (!sarraf) return reply.code(422).send({ error: "not a member of a sarraf", code: "not-a-member" });
    const settings = loadTomanSettings(db);
    const t = now();
    const rate = sellRateToman(db, sarraf);
    const left7d = max0(settings.deal.perCustomer7d - customerUsed7d(db, who, t));
    let max = min(settings.deal.perDeal, left7d);
    let floatUsdt: bigint | null = null;
    let roomToman: bigint | null = null;
    if (r) {
      try {
        const floats = await floatsFor(r);
        const own = BigInt(r.sarraf);
        const member = home === r.sarraf;
        floatUsdt = floats.filter((f) => f.trancheId !== own || member).reduce((m, f) => {
          const left = f.amount - floatPromised(db, r!.rep, f.trancheId, t);
          return left > m ? left : m;
        }, 0n);
      } catch {
        return reply.code(503).send({ error: "the chain could not be read; try again" });
      }
      max = min(max, floatUsdt);
      try {
        const f = figuresOf(db, r.rep, settings, d, t)!;
        roomToman = f.stopReceiving ? 0n : max0(f.receiveRoom - incomingToman(db, r.rep, t));
      } catch (e) {
        if (!(e instanceof LedgerTampered)) throw e;
        roomToman = 0n;
      }
    }
    if (rate) {
      if (roomToman !== null) max = min(max, usdtForToman(roomToman, rate));
      if (way === "pos") max = min(max, usdtForToman(max0(settings.posCustomerDay - posToday(db, settings, who, t)), rate));
      if (by) max = min(max, usdtForToman(methodLimit(settings, by), rate));
    } else max = 0n;
    return {
      sarraf: sarrafLabel(sarraf),
      ownSarraf: home === sarraf,
      representative: r ? { handle: deps.handleOf(r.rep), kind: r.kind, open: r.open && !r.paused } : null,
      rate: rate === null ? null : str(rate),
      ways: r ? waysOf(r) : (["pos", "transfer", "cash"] as PurchaseWay[]),
      maxUsdt: str(max0(max)),
      floatUsdt: floatUsdt === null ? null : str(max0(floatUsdt)),
      perDealUsdt: str(settings.deal.perDeal),
      left7dUsdt: str(left7d),
      posDayToman: str(settings.posCustomerDay),
      name: nameTerms(db, deps, who),
    };
  });

  app.post("/toman/purchases", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (deps.limited(who, reply)) return reply;
    if (!deps.escrow) return reply.code(503).send({ error: "toman purchases are off: the escrow is not deployed here", code: "no-escrow" });
    if (!key) return reply.code(503).send({ error: "toman purchases are off: the server has no data key", code: "no-data-key" });
    const b = createBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const q = b.data;
    const transferBy = q.transferBy ?? null;
    const t0 = now();
    const settings = loadTomanSettings(db);
    const answer = settings.repAnswerSeconds;
    if (!q.rep) {
      // A code to show: the representative who scans it is bound then (every rule is checked again there).
      const refused = customerRefusal(db, deps, who);
      if (refused) return reply.code(422).send({ error: refused.message, code: refused.code });
      if (q.usdt <= 0n || q.usdt > settings.deal.perDeal) return reply.code(422).send({ error: "above the largest toman deal", code: "per-deal", mostUsdt: str(settings.deal.perDeal) });
      const open = purchasesOf(db, who).filter((p) => p.customer === who && p.state === "requested" && !p.rep && (p.answerBy ?? 0) >= t0);
      if (open.length >= 3) return reply.code(429).send({ error: "at most three codes at a time", code: "too-many" });
      const id = randomUUID();
      insertPurchase(db, {
        id,
        customer: who,
        rep: null,
        sarraf: null,
        way: q.way,
        transferBy,
        usdt: q.usdt,
        toman: 0n,
        rate: 0n,
        account: null,
        trancheId: null,
        pickup: newPickup(),
        state: "requested",
        answerBy: t0 + answer,
        createdAt: t0,
      });
      return reply.code(201).send({ purchase: view(getPurchase(db, id)!, "customer") });
    }
    const code = codeFromScan(q.rep);
    const repAddr = code ? repOfCode(db, code) : undefined;
    const r = repAddr ? getRep(db, repAddr) : undefined;
    if (!r) return reply.code(404).send({ error: "no such representative", code: "no-such-representative" });
    let floats: Floats;
    try {
      floats = await floatsFor(r);
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    // Everything below is synchronous: no await between the checks and the writes.
    const fresh = getRep(db, r.rep)!;
    const out = db.transaction(() => {
      const bnd = bind(fresh, who, q.usdt, q.way, transferBy, floats);
      if (!bnd.ok) return bnd;
      const t = now();
      const opened = openDeal(db, { key, settings: loadTomanSettings(db), homeOf: deps.homeOf, isCertified: deps.isCertified, now: t }, { customer: who, sarraf: fresh.sarraf, rep: fresh.rep, usdt: q.usdt, direction: "customer-buys" });
      if (!opened.ok) return { ok: false as const, status: 422, code: opened.code, message: opened.message };
      insertPurchase(db, {
        id: opened.deal.id,
        customer: who,
        rep: fresh.rep,
        sarraf: fresh.sarraf,
        way: q.way,
        transferBy,
        usdt: q.usdt,
        toman: bnd.toman,
        rate: bnd.rate,
        account: bnd.account,
        trancheId: bnd.trancheId,
        pickup: null,
        state: "requested",
        answerBy: t + answer,
        createdAt: t,
      });
      return { ok: true as const, id: opened.deal.id };
    })();
    if (!out.ok) return refuse(reply, out);
    return reply.code(201).send({ purchase: view(getPurchase(db, out.id)!, "customer") });
  });

  app.post("/toman/purchases/claim", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (deps.limited(who, reply)) return reply;
    if (!deps.escrow || !key) return reply.code(503).send({ error: "toman purchases are off here", code: "no-escrow" });
    const b = claimBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const r = getRep(db, who);
    if (!r) return reply.code(403).send({ error: "not a representative", code: "not-a-representative" });
    const code = pickupFromScan(b.data.code);
    const p0 = code ? purchaseByPickup(db, code) : undefined;
    if (!p0 || p0.rep || p0.state !== "requested") return reply.code(404).send({ error: "no such code", code: "no-such-code" });
    if (lapse(p0).state !== "requested") return reply.code(409).send({ error: "this code has expired", code: "expired" });
    let floats: Floats;
    try {
      floats = await floatsFor(r);
    } catch {
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    const out = db.transaction(() => {
      const p = getPurchase(db, p0.id)!;
      if (p.rep || p.state !== "requested") return { ok: false as const, status: 409, code: "taken", message: "another representative has this code" };
      const fresh = getRep(db, who)!;
      const bnd = bind(fresh, p.customer, p.usdt, p.way, p.transferBy, floats, p.id);
      if (!bnd.ok) return bnd;
      const t = now();
      const opened = openDeal(
        db,
        { key, settings: loadTomanSettings(db), homeOf: deps.homeOf, isCertified: deps.isCertified, now: t },
        { customer: p.customer, sarraf: fresh.sarraf, rep: fresh.rep, usdt: p.usdt, direction: "customer-buys", id: p.id },
      );
      if (!opened.ok) return { ok: false as const, status: 422, code: opened.code, message: opened.message };
      updatePurchase(
        db,
        p.id,
        { rep: fresh.rep, sarraf: fresh.sarraf, toman: bnd.toman, rate: bnd.rate, account: bnd.account, trancheId: bnd.trancheId, pickup: null, answerBy: t + loadTomanSettings(db).repAnswerSeconds },
        t,
      );
      return { ok: true as const };
    })();
    if (!out.ok) return refuse(reply, out);
    return { purchase: view(getPurchase(db, p0.id)!, "representative") };
  });

  app.get("/toman/purchases", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    return { purchases: purchasesOf(db, who).map(lapse).map((p) => view(p, roleOf(p, who)!)) };
  });

  app.get("/toman/purchases/:id", async (req, reply) => {
    const p = party((req.params as { id: string }).id, deps.reader(req), reply);
    if (!p) return reply;
    return view(p.p, p.role);
  });

  app.post("/toman/purchases/:id/answer", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "representative") return reply.code(403).send({ error: "the representative answers" });
    const b = answerBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "to accept, hold the hawala (openFromFloat); this route only turns a request down" });
    if (p.p.state !== "requested") return reply.code(409).send({ error: "nothing to answer", code: p.p.state });
    endPurchase(db, p.p, "declined", now());
    return { purchase: view(getPurchase(db, p.p.id)!, "representative") };
  });

  app.post("/toman/purchases/:id/cancel", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "customer") return reply.code(403).send({ error: "the customer cancels a request" });
    if (p.p.state !== "requested") return reply.code(409).send({ error: "the hawala is held already: it goes back by itself when the 15 minutes pass", code: p.p.state });
    endPurchase(db, p.p, "cancelled", now());
    return { purchase: view(getPurchase(db, p.p.id)!, "customer") };
  });

  app.post("/toman/purchases/:id/sync", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (deps.limited(who!, reply)) return reply;
    const b = syncBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    let cur = p.p;
    try {
      if (b.data.txHash && cur.escrowId === null) {
        if (p.role !== "representative") return reply.code(403).send({ error: "the representative's hold links the purchase" });
        const err = await link(cur, b.data.txHash as Hex);
        if (err) return reply.code(409).send(err === "lapsed" ? { error: "the request lapsed and can no longer be held: the hawala goes back to the float in 15 minutes", code: "lapsed" } : { error: err, code: "not-linked" });
        cur = getPurchase(db, cur.id)!;
      }
      cur = await refresh(cur);
    } catch (e) {
      if (e instanceof LedgerTampered) return reply.code(409).send({ error: "the representative's records do not verify" });
      console.log(`[toman] purchase sync: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
      return reply.code(503).send({ error: "the chain could not be read; try again" });
    }
    return { purchase: view(cur, p.role) };
  });

  /** Hashes already used on chain (the escrow accepts each once). */
  async function usedOnChain(hashes: (string | null)[]): Promise<boolean> {
    for (const h of hashes) if (h && (await deps.escrow!.evidenceUsed(h as Hex))) return true;
    return false;
  }

  app.post("/toman/purchases/:id/paid", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "customer") return reply.code(403).send({ error: "the customer says they paid" });
    if (deps.limited(who!, reply)) return reply;
    if (!key || !deps.escrow) return reply.code(503).send({ error: "toman receipts are off here" });
    if (p.p.state !== "held" || p.p.escrowId === null) return reply.code(409).send({ error: "this purchase is not waiting for a payment", code: p.p.state });
    if (p.p.payBy !== null && now() >= p.p.payBy) return reply.code(409).send({ error: "the 15 minutes have passed", code: "too-late" });
    // A recorded return does not stop this: it is the representative's word, and only a part marked sent can be disputed.
    const b = paidBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const ev = evidence(b.data, reply);
    if (!ev) return reply;
    // A کارتخوان slip or a transfer has a receipt; cash has none.
    if (p.p.way !== "cash" && !ev.image && !ev.code) return reply.code(400).send({ error: "add the receipt: its picture or its tracking number", code: "no-receipt" });
    let hashes: { receiptHash: string | null; codeHash: string | null } = { receiptHash: null, codeHash: null };
    if (ev.image || ev.code) {
      const r = storePurchaseReceipt(db, key, p.p.id, "customer", ev, now());
      if (!r.ok) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
      hashes = r;
      try {
        if (await usedOnChain([r.receiptHash, r.codeHash])) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
      } catch {
        return reply.code(503).send({ error: "the chain could not be read; try again" });
      }
    }
    return { dealId: str(p.p.escrowId), partId: 0, receiptHash: hashes.receiptHash ?? ZERO_HASH, codeHash: hashes.codeHash ?? ZERO_HASH };
  });

  app.post("/toman/purchases/:id/received", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "representative") return reply.code(403).send({ error: "the representative who received the toman confirms it" });
    if (deps.limited(who!, reply)) return reply;
    if (!key || !deps.escrow) return reply.code(503).send({ error: "toman receipts are off here" });
    if ((p.p.state !== "held" && p.p.state !== "sent" && p.p.state !== "disputed") || p.p.escrowId === null)
      return reply.code(409).send({ error: "nothing to confirm on this purchase", code: p.p.state });
    // Marked paid after a return: the customer may have paid again from their own account.
    if (p.p.back && p.p.state === "held") return reply.code(409).send({ error: "you sent this transfer back", code: "sent-back" });
    const b = receivedBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    // The card that paid (کارتخوان) or the account that sent must be in the customer's checked name.
    if (p.p.way !== "cash" && b.data.nameMatches !== true)
      return reply.code(422).send({ error: "check that the name on the card or the transfer is the customer's checked name", code: "name-not-matched" });
    const ev = evidence(b.data, reply);
    if (!ev) return reply;
    if (p.p.way === "pos" && !ev.image && !ev.code) return reply.code(400).send({ error: "photograph the کارتخوان slip or type its number", code: "no-receipt" });
    if (ev.image || ev.code) {
      const r = storePurchaseReceipt(db, key, p.p.id, "representative", ev, now());
      if (!r.ok) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
      try {
        // One slip, one number: what the customer marked this same purchase paid with is not used elsewhere.
        const theirs = purchaseReceipts(db, p.p.id).find((x) => x.by === "customer");
        const own = [r.receiptHash, r.codeHash].filter((h) => h !== theirs?.receiptHash && h !== theirs?.codeHash);
        if (await usedOnChain(own)) return reply.code(409).send({ error: "this receipt or tracking number was already used", code: "evidence-used" });
      } catch {
        return reply.code(503).send({ error: "the chain could not be read; try again" });
      }
    }
    return { dealId: str(p.p.escrowId), partId: 0 };
  });

  app.post("/toman/purchases/:id/sent-back", async (req, reply) => {
    const who = deps.reader(req);
    const p = party((req.params as { id: string }).id, who, reply);
    if (!p) return reply;
    if (p.role !== "representative") return reply.code(403).send({ error: "the representative records toman it sent back" });
    if (deps.limited(who!, reply)) return reply;
    if (!key) return reply.code(503).send({ error: "toman receipts are off here" });
    if (p.p.way !== "transfer") return reply.code(409).send({ error: "only a transfer is sent back", code: "not-a-transfer" });
    if (p.p.state !== "held" && p.p.state !== "sent") return reply.code(409).send({ error: "nothing to send back on this purchase", code: p.p.state });
    if (p.p.back) return reply.code(409).send({ error: "already recorded", code: "sent-back" });
    const b = backBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const ev = evidence(b.data, reply);
    if (!ev) return reply;
    if (!ev.image) return reply.code(400).send({ error: "add the picture of the return's receipt", code: "no-receipt" });
    const t = now();
    const out = db.transaction(() => {
      const r = storePurchaseReceipt(db, key, p.p.id, "back", ev, t);
      if (!r.ok) return false;
      // The toman went back out of the account it came into: a payment that uses that account's limits.
      updatePurchase(db, p.p.id, { back: { at: t, account: p.p.account ?? "", amount: p.p.toman } }, t);
      return true;
    })();
    if (!out) return reply.code(409).send({ error: "this tracking number was already used", code: "evidence-used" });
    return { purchase: view(getPurchase(db, p.p.id)!, "representative") };
  });

  app.get("/toman/purchases/:id/receipt/:by", async (req, reply) => {
    const { id, by } = req.params as { id: string; by: string };
    const p = party(id, deps.reader(req), reply);
    if (!p) return reply;
    if (by !== "customer" && by !== "representative" && by !== "back") return reply.code(404).send({ error: "no receipt" });
    if (!key) return reply.code(503).send({ error: "toman receipts are off here" });
    const img = purchaseReceiptImage(db, key, p.p.id, by as ReceiptBy);
    if (!img) return reply.code(404).send({ error: "no receipt" });
    reply.header("cache-control", "private, no-store").header("content-type", img.mime);
    return reply.send(img.bytes);
  });

  return { syncAll, known: (dealId: bigint) => !!purchaseByEscrowId(db, dealId) };
}
