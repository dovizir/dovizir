/**
 * REST surface for the fiat-ramp product layer (docs/design/fiat-ramp.md §2/§3).
 * Registered onto the main Fastify app by server.ts.
 *
 *   Rates   POST /rates              set the current indicative board rate (signed)
 *           GET  /rates              list current rates (optional ?fiat=)
 *           GET  /rates/:sarraf/:fiat  one current record
 *   RFQ     POST /rfq                customer requests a quote for a specific trade
 *                                    (customer's own read session; <= 5 open each)
 *           GET  /rfq                inbox (?sarraf=) / history (?customer=)
 *           GET  /rfq/:id            RFQ + firm quote (once answered)
 *           POST /rfq/:id/quote      Sarraf answers with a signed FirmQuote
 *   Orders  POST /orders            customer accepts a FirmQuote → order (QUOTED)
 *           GET  /orders            ?sarraf= / ?customer= / ?status=
 *           GET  /orders/:id        order + quote + receipt meta  (?as= gated)
 *           POST /orders/:id/bank   per-order bank-detail exchange (counterparty-only)
 *           POST /orders/:id/receipt   upload bank receipt evidence (blob + hash)
 *           POST /orders/:id/iou-sent  off-ramp: customer sent/redeemed IOU on-chain
 *           POST /orders/:id/confirm   on-ramp: Sarraf issued IOU on-chain → SETTLED
 *           POST /orders/:id/reject    abort a non-terminal order
 *           An accepted price is good until `payBy`: later payments are refused.
 *   Session POST /session/challenge  MACed single-use nonce (5 min, stateless)
 *                                    (both session steps share a per-IP token bucket)
 *           POST /session        RampSession signature → 30-min bearer token
 *   Reads of /orders, /orders/:id, /rfq, /rfq/:id need `authorization: Bearer
 *   <token>` and only ever return the reader's own records (desk or customer).
 *   Receipt POST /receipts/:id/token  signed read-receipt → short-lived URL
 *           GET  /receipts/:id?t=     download blob (token from /token only)
 *
 * Every order mutation carries `auth`: a RampAction (sdk/auth.ts) signed by
 * the acting party, rebuilt server-side from (route order id, action,
 * payload) and single-use until it expires (≤ 10 min).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  buildRampActionTypedData,
  buildRampSessionTypedData,
  RAMP_AUTH_MAX_TTL_SECONDS,
  RAMP_SESSION_TTL_SECONDS,
  rampBankPayload,
  type RampAuthAction,
  verifyFirmQuote,
  type TypedDataVerifier,
  verifyIndicativeRate,
  type FirmQuote,
  type IndicativeRate,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { Notifier } from "./push.js";
import { consumeOnce, iouSentTxKey, wasUsed, initAuthSchema, verifierOf, verifySigned } from "./auth.js";
import { tokenBucket } from "./rate-limit.js";
import {
  ManualFiatVerifier,
  applyOrderEvent,
  IllegalTransitionError,
  type RampDirection,
} from "./ramp.js";
import {
  getFirmQuote,
  getOrderByQuote,
  getIndicativeRate,
  getOrder,
  getReceiptBlob,
  getReceiptMeta,
  getRfq,
  countOpenRfqs,
  insertFirmQuote,
  insertOrder,
  insertReceipt,
  insertRfq,
  listIndicativeRates,
  listOrders,
  listRfqs,
  markRfqQuoted,
  ordersSettledBy,
  RATE_RE,
  updateOrder,
  upsertIndicativeRate,
} from "./ramp-store.js";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte hex address");
// 65-byte ECDSA, or a longer ERC-1271 / ERC-6492 blob from a smart-account
// sarraf (passkey signatures are several hundred bytes). Capped at 4 KiB.
const signature = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/, "expected a hex signature of 65..4096 bytes");
const direction = z.enum(["on-ramp", "off-ramp"]);
const fiatCode = z.string().min(1).max(8);
const fiatRate = z.string().regex(RATE_RE, "expected a rate in plain digits");

// The signature covers the 32 bytes, not their spelling: one lower-case form,
// so the single-use checks on quote_id see 0xAB.. and 0xab.. as the same quote.
const quoteId = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase());

/** Whole stored units above zero (rial, lira; 6dp USDT base units). At most 30 digits: any session holder can store one. */
const positiveWhole = z.string().regex(/^(?=\d{1,30}$)0*[1-9]\d*$/, "expected a whole number above zero, at most 30 digits");

const indicativeBody = z.object({
  rate: z.object({
    sarraf: address,
    fiat: fiatCode,
    buyRate: fiatRate,
    sellRate: fiatRate,
    minUsdt: z.string(),
    maxUsdt: z.string(),
    effectiveFrom: z.number().int().nonnegative(),
    nonce: z.number().int().nonnegative(),
  }),
  signature,
});

const rfqBody = z.object({
  sarraf: address,
  customer: address,
  direction,
  fiat: fiatCode,
  usdtAmount: positiveWhole.optional(),
  fiatAmount: positiveWhole.optional(),
});

const quoteBody = z.object({
  quote: z.object({
    sarraf: address,
    customer: address,
    direction,
    // A request may name only the local amount: the quote must still say how much hawala.
    usdtAmount: positiveWhole,
    fiatAmount: z.string(),
    validUntil: z.number().int().positive(),
    quoteId,
    nonce: z.number().int().nonnegative(),
  }),
  signature,
  sarrafBank: z.string().optional(),
});

const acceptBody = z.object({
  quoteId,
  customerBank: z.string().max(500).optional(),
  payMethod: z.enum(["card", "transfer"]).optional(),
});

// Every order action carries a RampAction authorisation signed by the acting
// party (sdk/auth.ts). `as` is kept for wire compatibility; when present it
// must name the same party as the signature.
const rampAuth = z.object({
  party: address,
  expiresAt: z.union([z.number().int().positive(), z.string().regex(/^\d{1,12}$/)]),
  signature,
});

const bankBody = z.object({
  as: address.optional(),
  auth: rampAuth,
  sarrafBank: z.string().max(500).optional(),
  customerBank: z.string().max(500).optional(),
});

const receiptBody = z.object({
  as: address.optional(),
  auth: rampAuth,
  mime: z.string().regex(/^(image\/(png|jpe?g|webp|gif)|application\/pdf)$/i),
  dataBase64: z.string().min(1),
});

const iouSentBody = z.object({
  as: address.optional(),
  auth: rampAuth,
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
});

const confirmBody = z.object({
  as: address.optional(),
  auth: rampAuth,
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
});

const rejectBody = z.object({ as: address.optional(), auth: rampAuth });

const receiptTokenBody = z.object({ auth: rampAuth.optional() });
// Challenge nonce: "<expiresAt>.<random>.<hmac>" (stateless, see /session/challenge).
const sessionBody = z.object({
  party: address,
  nonce: z.string().regex(/^\d{1,12}\.[0-9a-f]{32}\.[0-9a-f]{64}$/),
  signature,
});

/** How long a session challenge nonce stays redeemable. */
export const SESSION_CHALLENGE_TTL_SECONDS = 300;
const MAP_CAP = 200_000;

/**
 * Insert unless full. Expired entries are swept first; a map still at the cap
 * REFUSES the new entry (false) rather than evicting a live one, so a flood
 * can never log real users out (it can only delay new sign-ins).
 */
function boundedSet<V extends { exp: number }>(m: Map<string, V>, k: string, v: V, t: number, cap = MAP_CAP): boolean {
  if (m.size >= cap) for (const [key, val] of m) if (val.exp <= t) m.delete(key);
  if (m.size >= cap) return false;
  m.set(k, v);
  return true;
}

/** At most this many unanswered RFQs per customer (younger than the window below). */
export const MAX_OPEN_RFQS = 5;
/** An unanswered RFQ older than this no longer counts against the customer. */
export const OPEN_RFQ_WINDOW_SECONDS = 3600;
/**
 * Per-IP budget shared by POST /session/challenge and POST /session: a burst
 * of 30, refilling 1 every 5 s. A sign-in costs 2, so one IP can hold at most
 * ~195 live sessions (30-min TTL) instead of filling the 200k session cap.
 */
/** Every payment by @handle needs a session, and many customers share one carrier IP. */
export const SESSION_RATE = { burst: 60, perSecond: 0.5 };

/** How long the customer has to pay (or send the hawala) at an accepted firm price. */
export const ORDER_PAY_WINDOW_SECONDS = 3600;
/** Taken after `payBy` all the same: a transfer or an upload that was already under way. */
export const ORDER_LATE_SECONDS = 600;

/** How long a receipt read URL stays valid. */
export const RECEIPT_URL_TTL_SECONDS = 300;

export function registerRampRoutes(
  app: FastifyInstance,
  deps: {
    db: DB;
    chainId: number;
    /** The deployment's ProtocolGuard: verifyingContract of every signed domain. */
    guard: string;
    chain?: TypedDataVerifier;
    now?: () => number;
    sessionRate?: { burst: number; perSecond: number };
    /**
     * Is `sarraf` certified on-chain right now? Required: an uncertified key
     * must never post rates, receive RFQs, quote or take orders (phishing desk).
     */
    isCertified: (sarraf: string) => boolean | Promise<boolean>;
    /**
     * Off-ramp: check on-chain that `txHash` succeeded and moved at least
     * `amount` IOU from `from` (customer) to `to` (sarraf), in a block no older
     * than `since`. null = verified, else the reason. Absent = IOU reports are refused (503).
     */
    /** Indexed transfers matching an off-ramp order, newest first. */
  findIouTransfers?: (q: { from: string; to: string; amount: bigint; since: number; until: number }) => string[];
  /** `since`: refuse a transfer mined earlier than this. `notAfter`: refuse one mined later. */
  verifyIouTransfer?: (q: { txHash: string; from: string; to: string; amount: bigint; since: number; notAfter?: number }) => Promise<string | null>;
    /** Test seam: map capacity for sessions / receipt links. */
    mapCap?: number;
    /** Web push (push.ts). Fire-and-forget: payloads carry a type + id only. */
    notify?: Notifier;
  },
): { reader: (req: { headers: Record<string, unknown> }) => string | null } {
  // `chain` (a viem PublicClient) verifies smart-account sarraf signatures
  // (ERC-1271/6492) as well as plain ECDSA; without it, ECDSA only.
  const { db, chainId, chain } = deps;
  const guard = deps.guard as `0x${string}`;
  const verifier = new ManualFiatVerifier();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const sigVerifier = verifierOf(chain);
  initAuthSchema(db);
  const mapCap = deps.mapCap ?? MAP_CAP;
  const certified = async (a: string) => {
    try {
      return (await deps.isCertified(a.toLowerCase())) === true;
    } catch {
      return false; // fail closed
    }
  };
  const notCertified = { error: "not a certified sarraf" };
  const notify: Notifier = (...a) => {
    try {
      deps.notify?.(...a);
    } catch {
      /* push is best effort: never fail a request over it */
    }
  };

  /**
   * Check a RampAction authorisation. The message is REBUILT here from the
   * route's order id, the action and the server-computed payload, so a
   * signature for another order, action, amount, bank text or receipt never
   * verifies. `parties` is who may perform this action on this order.
   * `consume` makes it single-use (every state-changing action).
   */
  async function authorize(
    raw: z.infer<typeof rampAuth>,
    as: string | undefined,
    orderId: string,
    action: RampAuthAction,
    payload: string,
    parties: string[],
    consume: boolean,
  ): Promise<{ ok: true; party: string } | { ok: false; code: number; error: string }> {
    const party = raw.party.toLowerCase();
    if (as !== undefined && as.toLowerCase() !== party)
      return { ok: false, code: 400, error: "`as` does not match the signing party" };
    const expiresAt = Number(raw.expiresAt);
    const t = now();
    if (expiresAt <= t) return { ok: false, code: 401, error: "authorisation expired" };
    if (expiresAt - t > RAMP_AUTH_MAX_TTL_SECONDS)
      return { ok: false, code: 401, error: "authorisation lifetime too long" };
    if (!parties.includes(party)) return { ok: false, code: 403, error: "not allowed for this party" };
    const typed = buildRampActionTypedData(
      { party: raw.party as `0x${string}`, orderId, action, payload, expiresAt: BigInt(expiresAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(sigVerifier, raw.party, typed, raw.signature)))
      return { ok: false, code: 401, error: "signature does not match the party" };
    if (consume && !consumeOnce(db, typed, expiresAt, now()))
      return { ok: false, code: 409, error: "authorisation already used" };
    return { ok: true, party };
  }

  // Receipt read tokens: opaque, random, short-lived, bound to one receipt.
  // In memory on purpose: a restart only forces a fresh signature.
  const receiptTokens = new Map<string, { receiptId: string; exp: number }>();

  // ------------------------------------------------- read sessions
  // Private reads (orders, RFQs, receipt links) need a bearer token from one
  // RampSession signature over a server nonce: one prompt per 30 minutes,
  // bound to the signing address and to THIS indexer process (the nonce is
  // MACed with a per-process secret). Challenges are stateless, so flooding
  // /session/challenge costs nothing; a nonce is consumed (sqlite, until it
  // expires) only once a valid signature over it arrives.
  const challengeKey = randomBytes(32);
  const mac = (body: string) => createHmac("sha256", challengeKey).update(body).digest();
  const sessions = new Map<string, { party: string; exp: number }>();
  // Minting is per-IP rate limited (both steps, one bucket): throwaway keys
  // could otherwise churn the session cap and evict real users' sessions.
  // req.ip honours X-Forwarded-For only as configured in server.ts (trustProxy).
  const sessionBucket = tokenBucket({ ...(deps.sessionRate ?? SESSION_RATE), now });
  function limited(req: { ip: string }, reply: { header: (k: string, v: string) => unknown }): boolean {
    const r = sessionBucket(req.ip);
    if (r.ok) return false;
    reply.header("retry-after", String(r.retryAfter));
    return true;
  }
  const tooMany = { error: "too many sign-in attempts, retry later" };

  /** The authenticated reader, or null. Header: `authorization: Bearer <token>`. */
  function reader(req: { headers: Record<string, unknown> }): string | null {
    const h = req.headers["authorization"];
    if (typeof h !== "string" || !h.startsWith("Bearer ")) return null;
    const s = sessions.get(h.slice(7));
    if (!s) return null;
    if (s.exp <= now()) {
      sessions.delete(h.slice(7));
      return null;
    }
    return s.party;
  }

  app.post("/session/challenge", async (req, reply) => {
    if (limited(req, reply)) return reply.code(429).send(tooMany);
    const exp = now() + SESSION_CHALLENGE_TTL_SECONDS;
    const body = `${exp}.${randomBytes(16).toString("hex")}`;
    return { nonce: `${body}.${mac(body).toString("hex")}`, expiresAt: exp };
  });

  app.post("/session", async (req, reply) => {
    if (limited(req, reply)) return reply.code(429).send(tooMany);
    const parsed = sessionBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const { party, nonce, signature: sig } = parsed.data;
    const [expS, rand, tag] = nonce.split(".");
    const exp = Number(expS);
    const good = mac(`${expS}.${rand}`);
    if (!timingSafeEqual(good, Buffer.from(tag, "hex")) || exp <= now() || exp > now() + SESSION_CHALLENGE_TTL_SECONDS)
      return reply.code(401).send({ error: "unknown or expired challenge" });
    const typed = buildRampSessionTypedData(
      { party: party as `0x${string}`, purpose: "ramp-read", nonce },
      chainId,
      guard,
    );
    if (!(await verifySigned(sigVerifier, party, typed, sig)))
      return reply.code(401).send({ error: "signature does not match the party" });
    // Single-use per NONCE (whoever signs it): synchronous insert after the await, so only one racer wins.
    const nonceKey = { domain: { name: "session-nonce" }, types: { Nonce: [{ name: "n", type: "string" }] }, primaryType: "Nonce", message: { n: nonce } };
    if (!consumeOnce(db, nonceKey, exp, now())) return reply.code(401).send({ error: "challenge already used" });
    const t = now();
    const token = randomBytes(32).toString("base64url");
    const sessionExp = t + RAMP_SESSION_TTL_SECONDS;
    if (!boundedSet(sessions, token, { party: party.toLowerCase(), exp: sessionExp }, t, mapCap))
      return reply.code(503).send({ error: "too many open sessions, retry later" });
    return { token, party: party.toLowerCase(), expiresAt: sessionExp };
  });

  /**
   * Resolve a list filter against the reader: a reader may only list as
   * itself (as the desk, or as the customer). No filter = both roles.
   */
  function scopedFilter(
    who: string,
    q: { sarraf?: string; customer?: string },
  ): { ok: true; filters: { sarraf?: string; customer?: string }[] } | { ok: false } {
    const sarraf = q.sarraf?.toLowerCase();
    const customer = q.customer?.toLowerCase();
    if ((sarraf && sarraf !== who) || (customer && customer !== who)) return { ok: false };
    if (sarraf || customer) return { ok: true, filters: [{ sarraf, customer }] };
    return { ok: true, filters: [{ sarraf: who }, { customer: who }] };
  }
  const unauth = { error: "sign in to read: POST /session/challenge, then /session" };

  // ------------------------------------------------------------- rates

  app.post("/rates", async (req, reply) => {
    const parsed = indicativeBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const { rate, signature: sig } = parsed.data;
    const typed: IndicativeRate = {
      sarraf: rate.sarraf as `0x${string}`,
      fiat: rate.fiat,
      buyRate: rate.buyRate,
      sellRate: rate.sellRate,
      minUsdt: rate.minUsdt,
      maxUsdt: rate.maxUsdt,
      effectiveFrom: BigInt(rate.effectiveFrom),
      nonce: BigInt(rate.nonce),
    };
    const ok = await verifyIndicativeRate(typed, sig as `0x${string}`, chainId, guard, chain);
    if (!ok) return reply.code(401).send({ error: "signature does not match rate.sarraf" });
    if (!(await certified(rate.sarraf))) return reply.code(403).send(notCertified);
    const fresh = upsertIndicativeRate(db, {
      sarraf: rate.sarraf.toLowerCase(),
      fiat: rate.fiat,
      buyRate: rate.buyRate,
      sellRate: rate.sellRate,
      minUsdt: rate.minUsdt,
      maxUsdt: rate.maxUsdt,
      effectiveFrom: rate.effectiveFrom,
      nonce: rate.nonce,
      signature: sig,
      updatedAt: now(),
    });
    if (!fresh) return reply.code(409).send({ error: "stale rate: nonce must increase" });
    return reply.code(201).send({ ok: true, sarraf: rate.sarraf.toLowerCase(), fiat: rate.fiat });
  });

  // The public board lists certified sarrafs only (a decertified sarraf's
  // old rates disappear with the certificate).
  app.get("/rates", async (req) => {
    const fiat = (req.query as { fiat?: string }).fiat;
    const all = listIndicativeRates(db, fiat);
    const keep = await Promise.all(all.map((r) => certified(r.sarraf)));
    return { rates: all.filter((_, i) => keep[i]) };
  });

  app.get("/rates/:sarraf/:fiat", async (req, reply) => {
    const { sarraf, fiat } = req.params as { sarraf: string; fiat: string };
    if (!/^0x[0-9a-fA-F]{40}$/.test(sarraf)) return reply.code(400).send({ error: "bad sarraf" });
    const rate = getIndicativeRate(db, sarraf, fiat);
    // No rate posted yet (a new desk) or an uncertified sarraf is a normal state,
    // not a missing route: answer null so browsers don't log a 404 on every
    // home/cash screen. Uncertified sarrafs never get a rate (phishing-desk fix).
    if (!rate || !(await certified(sarraf))) return reply.type("application/json").send("null");
    return rate;
  });

  // -------------------------------------------------------------- RFQ

  // Filing an RFQ needs the customer's read session (the cash-in/out pages
  // already hold one): no RFQs in someone else's name, and a cap on open ones.
  app.post("/rfq", { bodyLimit: 4 * 1024 }, async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const parsed = rfqBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    if (!parsed.data.usdtAmount && !parsed.data.fiatAmount) {
      return reply.code(400).send({ error: "provide usdtAmount or fiatAmount" });
    }
    if (parsed.data.customer.toLowerCase() !== who)
      return reply.code(403).send({ error: "you can only request quotes for yourself" });
    if (!(await certified(parsed.data.sarraf))) return reply.code(403).send(notCertified);
    // Synchronous count-then-insert (no await from here on): racers cannot overshoot.
    if (countOpenRfqs(db, who, now() - OPEN_RFQ_WINDOW_SECONDS) >= MAX_OPEN_RFQS)
      return reply.code(429).send({ error: `at most ${MAX_OPEN_RFQS} open quote requests; wait for answers` });
    const rfq = insertRfq(db, parsed.data as never, now());
    notify(rfq.sarraf, "desk-rfq", rfq.id);
    return reply.code(201).send(rfq);
  });

  app.get("/rfq", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const scope = scopedFilter(who, req.query as { sarraf?: string; customer?: string });
    if (!scope.ok) return reply.code(403).send({ error: "you can only list your own RFQs" });
    const seen = new Set<string>();
    const rfqs = scope.filters
      .flatMap((f) => listRfqs(db, f))
      .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
    return { rfqs };
  });

  app.get("/rfq/:id", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const { id } = req.params as { id: string };
    const rfq = getRfq(db, id);
    if (!rfq) return reply.code(404).send({ error: "rfq not found" });
    if (who !== rfq.sarraf && who !== rfq.customer) return reply.code(403).send({ error: "not a party to this RFQ" });
    const quote = rfq.quoteId ? getFirmQuote(db, rfq.quoteId) : undefined;
    return { rfq, quote };
  });

  app.post("/rfq/:id/quote", async (req, reply) => {
    const { id } = req.params as { id: string };
    const rfq = getRfq(db, id);
    if (!rfq) return reply.code(404).send({ error: "rfq not found" });
    const parsed = quoteBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const { quote, signature: sig, sarrafBank } = parsed.data;
    if (quote.sarraf.toLowerCase() !== rfq.sarraf || quote.customer.toLowerCase() !== rfq.customer) {
      return reply.code(400).send({ error: "quote parties do not match the RFQ" });
    }
    // The signed quote names no RFQ: bind it here to the RFQ's direction, and
    // make its quoteId single-use (one signed price answers one RFQ only).
    if (quote.direction !== rfq.direction) return reply.code(400).send({ error: "quote direction does not match the RFQ" });
    if (getFirmQuote(db, quote.quoteId)) return reply.code(409).send({ error: "quote id already used" });
    const typed: FirmQuote = {
      sarraf: quote.sarraf as `0x${string}`,
      customer: quote.customer as `0x${string}`,
      direction: quote.direction as RampDirection,
      usdtAmount: quote.usdtAmount,
      fiatAmount: quote.fiatAmount,
      validUntil: BigInt(quote.validUntil),
      quoteId: quote.quoteId as `0x${string}`,
      nonce: BigInt(quote.nonce),
    };
    const ok = await verifyFirmQuote(typed, sig as `0x${string}`, chainId, guard, chain);
    if (!ok) return reply.code(401).send({ error: "signature does not match quote.sarraf" });
    if (!(await certified(rfq.sarraf))) return reply.code(403).send(notCertified);
    insertFirmQuote(db, {
      quoteId: quote.quoteId,
      rfqId: id,
      sarraf: rfq.sarraf,
      customer: rfq.customer,
      direction: quote.direction as RampDirection,
      fiat: rfq.fiat,
      usdtAmount: quote.usdtAmount,
      fiatAmount: quote.fiatAmount,
      validUntil: quote.validUntil,
      nonce: quote.nonce,
      signature: sig,
      createdAt: now(),
    });
    markRfqQuoted(db, id, quote.quoteId);
    notify(rfq.customer, "quote", id);
    // Optionally seed the Sarraf's bank details so an accepted on-ramp order can
    // immediately show the customer where to pay.
    return reply.code(201).send({ ok: true, quoteId: quote.quoteId, sarrafBank: sarrafBank ?? null });
  });

  // ------------------------------------------------------------ orders

  const payBy = (o: { createdAt: number }) => o.createdAt + ORDER_PAY_WINDOW_SECONDS;

  /** The order with its deadline. Only the sarraf sees transaction hashes. */
  function forParty<T extends { sarraf: string; createdAt: number; issueTx?: unknown; redeemTx?: unknown }>(o: T, who: string): T & { payBy: number } {
    if (who === o.sarraf) return { ...o, payBy: payBy(o) };
    const { issueTx: _i, redeemTx: _r, ...rest } = o;
    return { ...rest, payBy: payBy(o) } as T & { payBy: number };
  }

  // Accepting a quote is the CUSTOMER's act: it needs the customer's read
  // session (nobody accepts in someone else's name), and a certified sarraf.
  app.post("/orders", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const parsed = acceptBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const quote = getFirmQuote(db, parsed.data.quoteId);
    if (!quote) return reply.code(404).send({ error: "firm quote not found" });
    if (who !== quote.customer) return reply.code(403).send({ error: "only the quoted customer can accept" });
    if (quote.validUntil < now()) return reply.code(410).send({ error: "firm quote expired" });
    if (!(await certified(quote.sarraf))) return reply.code(403).send(notCertified);
    // Single-use: a firm price was computed for one order of one size, so a
    // second acceptance would bind the sarraf twice at a price offered once.
    // The unique index is the real guard (it survives concurrent accepts);
    // this turns the collision into a clear 409 instead of a 500.
    const existing = getOrderByQuote(db, quote.quoteId);
    if (existing) {
      return reply.code(409).send({ error: "firm quote already accepted", orderId: existing.id });
    }
    // Born OPEN, the customer's acceptance drives OPEN → QUOTED.
    const status = applyOrderEvent(quote.direction, "OPEN", "ACCEPT_QUOTE");
    const id = crypto.randomUUID();
    const ts = now();
    insertOrder(db, {
      id,
      quoteId: quote.quoteId,
      sarraf: quote.sarraf,
      customer: quote.customer,
      direction: quote.direction,
      fiat: quote.fiat,
      usdtAmount: quote.usdtAmount,
      fiatAmount: quote.fiatAmount,
      status,
      customerBank: parsed.data.customerBank,
      payMethod: parsed.data.payMethod,
      createdAt: ts,
      updatedAt: ts,
    });
    notify(quote.sarraf, "desk-accepted", id);
    return reply.code(201).send(forParty(getOrder(db, id)!, who));
  });

  app.get("/orders", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const q = req.query as { sarraf?: string; customer?: string; status?: string };
    const scope = scopedFilter(who, q);
    if (!scope.ok) return reply.code(403).send({ error: "you can only list your own orders" });
    const seen = new Set<string>();
    const orders = scope.filters
      .flatMap((f) => listOrders(db, { ...f, status: q.status as never }))
      .filter((o) => (seen.has(o.id) ? false : (seen.add(o.id), true)))
      .map((o) => forParty(o, who));
    return { orders };
  });

  app.get("/orders/:id", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    if (who !== order.sarraf && who !== order.customer) return reply.code(403).send({ error: "not a party to this order" });
    const quote = getFirmQuote(db, order.quoteId);
    return { order: forParty(order, who), quote };
  });

  app.post("/orders/:id/bank", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = bankBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const auth = await authorize(
      parsed.data.auth, parsed.data.as, id, "bank",
      rampBankPayload(parsed.data), [order.sarraf, order.customer], true,
    );
    if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
    const who = auth.party;
    const patch: { sarrafBank?: string; customerBank?: string } = {};
    if (parsed.data.sarrafBank !== undefined && who === order.sarraf) patch.sarrafBank = parsed.data.sarrafBank;
    if (parsed.data.customerBank !== undefined && who === order.customer) patch.customerBank = parsed.data.customerBank;
    if (!Object.keys(patch).length) return reply.code(400).send({ error: "nothing to set for this party" });
    const updated = updateOrder(db, id, patch, now());
    if (patch.sarrafBank) notify(order.customer, "bank", id);
    return forParty(updated!, who);
  });

  app.post("/orders/:id/receipt", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = receiptBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });

    // On-ramp: customer uploads the fiat receipt. Off-ramp: Sarraf uploads the payout receipt.
    const event = order.direction === "on-ramp" ? "UPLOAD_RECEIPT" : "PAY_FIAT_RECEIPT";
    const expectedUploader = order.direction === "on-ramp" ? order.customer : order.sarraf;
    const blob = Buffer.from(parsed.data.dataBase64, "base64");
    if (blob.length === 0) return reply.code(400).send({ error: "empty receipt blob" });
    const hash = "0x" + createHash("sha256").update(blob).digest("hex");
    // The signature covers the receipt's sha256: a captured authorisation
    // cannot carry a different image.
    const auth = await authorize(parsed.data.auth, parsed.data.as, id, "receipt", hash, [expectedUploader], true);
    if (!auth.ok) {
      const error = auth.code === 403
        ? `receipt must be uploaded by the ${order.direction === "on-ramp" ? "customer" : "sarraf"}`
        : auth.error;
      return reply.code(auth.code).send({ error });
    }
    const who = auth.party;
    let nextStatus: string;
    try {
      nextStatus = applyOrderEvent(order.direction, order.status, event);
    } catch (e) {
      if (e instanceof IllegalTransitionError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    if (order.direction === "on-ramp" && now() > payBy(order) + ORDER_LATE_SECONDS)
      return reply.code(410).send({ error: "the time to pay at this price is over" });
    const receipt = insertReceipt(
      db,
      { orderId: id, uploader: who, mime: parsed.data.mime, hash, blob },
      now(),
    );

    // Run the IFiatVerifier seam (manual today; per-corridor bank API later).
    const verdict = await verifier.verify({
      direction: order.direction,
      fiat: order.fiat,
      fiatAmount: order.fiatAmount,
      receiptHash: hash,
      receiptMime: parsed.data.mime,
    });

    const updated = updateOrder(db, id, { status: nextStatus as never, receiptId: receipt.id }, now());
    // On-ramp: the desk has a receipt to check. Off-ramp: the payout receipt settles the order.
    if (order.direction === "on-ramp") notify(order.sarraf, "desk-receipt", id);
    else if (nextStatus === "SETTLED") notify(order.customer, "settled", id);
    return reply.code(201).send({ order: forParty(updated!, who), receipt: { id: receipt.id, hash }, verification: verdict });
  });

  app.post("/orders/:id/iou-sent", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = iouSentBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const reported = parsed.data.txHash?.toLowerCase() ?? "";
    const auth = await authorize(parsed.data.auth, parsed.data.as, id, "iou-sent", reported, [order.customer], true);
    if (!auth.ok) {
      const error = auth.code === 403 ? "only the customer reports the IOU send" : auth.error;
      return reply.code(auth.code).send({ error });
    }
    let nextStatus: string;
    try {
      nextStatus = applyOrderEvent(order.direction, order.status, "IOU_SENT");
    } catch (e) {
      if (e instanceof IllegalTransitionError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    // The hash must be a mined, successful transfer of the order amount from
    // the customer to the sarraf: a made-up hash never gets fiat paid out.
    if (!deps.verifyIouTransfer) return reply.code(503).send({ error: "IOU transfer verification unavailable" });
    const amount = BigInt(order.usdtAmount);
    const until = payBy(order) + ORDER_LATE_SECONDS;
    const txKeyOf = iouSentTxKey;
    // Only a transfer made for this order (a minute of clock skew allowed).
    const since = order.createdAt - 60;
    // No hash (a member never handles one): the newest matching transfer the
    // indexer has seen that no other order claimed.
    const txHash =
      reported ||
      (deps
        .findIouTransfers?.({ from: order.customer, to: order.sarraf, amount, since, until })
        .find((h) => !wasUsed(db, txKeyOf(h.toLowerCase())))
        ?.toLowerCase() ??
        "");
    if (!txHash) return reply.code(422).send({ error: "no matching transfer seen yet; try again in a moment" });
    const bad = await deps.verifyIouTransfer({ txHash, from: order.customer, to: order.sarraf, amount, since, notAfter: now() > until ? until : undefined });
    if (bad) return reply.code(422).send({ error: bad });
    // Re-check after the await (no await from here on), and one tx pays one order.
    const fresh = getOrder(db, id)!;
    if (fresh.status !== order.status) return reply.code(409).send({ error: "order changed, reload" });
    if (!consumeOnce(db, txKeyOf(txHash), 4_102_444_800 /* 2100-01-01 */, now()))
      return reply.code(409).send({ error: "this transaction was already reported for an order" });
    const sent = updateOrder(db, id, { status: nextStatus as never, redeemTx: txHash }, now());
    notify(order.sarraf, "desk-iou", id);
    return forParty(sent!, order.customer);
  });

  app.post("/orders/:id/confirm", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = confirmBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const auth = await authorize(
      parsed.data.auth, parsed.data.as, id, "confirm", parsed.data.txHash?.toLowerCase() ?? "", [order.sarraf], true,
    );
    if (!auth.ok) {
      const error = auth.code === 403 ? "only the Sarraf confirms + issues" : auth.error;
      return reply.code(auth.code).send({ error });
    }
    if (order.status === "SETTLED") return { order, alreadySettled: true };
    // Manual fiat verification gate (the Sarraf eyeballed the receipt).
    const verdict = await verifier.verify({
      direction: order.direction,
      fiat: order.fiat,
      fiatAmount: order.fiatAmount,
      receiptHash: order.receiptId ? "0x" + "0".repeat(64) : "",
      receiptMime: "",
    });
    let nextStatus: string;
    try {
      nextStatus = applyOrderEvent(order.direction, order.status, "ISSUE_CONFIRMED");
    } catch (e) {
      if (e instanceof IllegalTransitionError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    // The sync may have given this hand-out to another order of the same amount
    // (the event names none). The desk's word decides: that order is open again.
    const { txHash } = parsed.data;
    const guessed = txHash && ordersSettledBy(db, txHash, order.sarraf, order.customer, order.usdtAmount).find((o) => o.id !== id);
    if (guessed) updateOrder(db, guessed.id, { status: "FIAT_CLAIMED", issueTx: undefined }, now());
    const updated = updateOrder(db, id, { status: nextStatus as never, issueTx: txHash }, now());
    if (nextStatus === "SETTLED") notify(order.customer, "settled", id);
    return { order: updated, verification: verdict };
  });

  app.post("/orders/:id/reject", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = rejectBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    // Once the customer's IOU is on-chain (off-ramp IOU_SENT) only the sarraf
    // may abort: the customer must not walk away from a paid-out order.
    const rejecters = order.status === "IOU_SENT" ? [order.sarraf] : [order.sarraf, order.customer];
    const auth = await authorize(parsed.data.auth, parsed.data.as, id, "reject", "", rejecters, true);
    if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
    let nextStatus: string;
    try {
      nextStatus = applyOrderEvent(order.direction, order.status, "REJECT");
    } catch (e) {
      if (e instanceof IllegalTransitionError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    const rejected = updateOrder(db, id, { status: nextStatus as never }, now());
    // Tell the other side (the one who did not reject).
    if (auth.party === order.sarraf) notify(order.customer, "rejected", id);
    else notify(order.sarraf, "desk-rejected", id);
    return forParty(rejected!, auth.party);
  });

  // --------------------------------------------------------- receipt blob

  /**
   * Exchange a signed "read-receipt" authorisation for a short-lived URL. The
   * signed payload is the receipt id and the signed order id must be the
   * receipt's own order: a token for one receipt opens nothing else.
   */
  app.post("/receipts/:id/token", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = receiptTokenBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const meta = getReceiptMeta(db, id);
    const order = meta ? getOrder(db, meta.orderId) : undefined;
    if (!meta || !order) return reply.code(404).send({ error: "receipt not found" });
    // Either a read session (no extra prompt) or a per-receipt signature.
    const who = reader(req);
    if (who) {
      if (who !== order.sarraf && who !== order.customer) return reply.code(403).send({ error: "not a party to this order" });
    } else {
      if (!parsed.data.auth) return reply.code(401).send(unauth);
      const auth = await authorize(parsed.data.auth, undefined, order.id, "read-receipt", id, [order.sarraf, order.customer], false);
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
    }
    const t = now();
    const token = randomBytes(32).toString("base64url");
    const exp = t + RECEIPT_URL_TTL_SECONDS;
    if (!boundedSet(receiptTokens, token, { receiptId: id, exp }, t, mapCap))
      return reply.code(503).send({ error: "too many open receipt links, retry later" });
    return { url: `/receipts/${encodeURIComponent(id)}?t=${token}`, expiresAt: exp };
  });

  app.get("/receipts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const token = (req.query as { t?: unknown }).t;
    const grant = typeof token === "string" ? receiptTokens.get(token) : undefined;
    if (!grant || grant.receiptId !== id || grant.exp <= now()) {
      return reply.code(403).send({ error: "a valid signed receipt link is required" });
    }
    const blob = getReceiptBlob(db, id);
    if (!blob) return reply.code(404).send({ error: "receipt not found" });
    return reply
      .header("content-type", blob.mime)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .send(blob.blob);
  });
  return { reader };
}
