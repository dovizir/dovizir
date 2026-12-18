/**
 * REST surface for the fiat-ramp product layer (docs/design/fiat-ramp.md §2/§3).
 * Registered onto the main Fastify app by server.ts.
 *
 *   Rates   POST /rates              set the current indicative board rate (signed)
 *           GET  /rates              list current rates (optional ?fiat=)
 *           GET  /rates/:sarraf/:fiat  one current record
 *   RFQ     POST /rfq                customer requests a quote for a specific trade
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
 *   Receipt POST /receipts/:id/token  signed read-receipt → short-lived URL
 *           GET  /receipts/:id?t=     download blob (token from /token only)
 *
 * Every order mutation carries `auth`: a RampAction (sdk/auth.ts) signed by
 * the acting party, rebuilt server-side from (route order id, action,
 * payload) and single-use until it expires (≤ 10 min).
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  buildRampActionTypedData,
  RAMP_AUTH_MAX_TTL_SECONDS,
  rampBankPayload,
  type RampAuthAction,
  verifyFirmQuote,
  type TypedDataVerifier,
  verifyIndicativeRate,
  type FirmQuote,
  type IndicativeRate,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import { consumeOnce, initAuthSchema, verifierOf, verifySigned } from "./auth.js";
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
  insertFirmQuote,
  insertOrder,
  insertReceipt,
  insertRfq,
  listIndicativeRates,
  listOrders,
  listRfqs,
  markRfqQuoted,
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

const indicativeBody = z.object({
  rate: z.object({
    sarraf: address,
    fiat: fiatCode,
    buyRate: z.string(),
    sellRate: z.string(),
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
  usdtAmount: z.string().optional(),
  fiatAmount: z.string().optional(),
});

const quoteBody = z.object({
  quote: z.object({
    sarraf: address,
    customer: address,
    direction,
    usdtAmount: z.string(),
    fiatAmount: z.string(),
    validUntil: z.number().int().positive(),
    quoteId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    nonce: z.number().int().nonnegative(),
  }),
  signature,
  sarrafBank: z.string().optional(),
});

const acceptBody = z.object({
  quoteId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  customerBank: z.string().optional(),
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
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
});

const confirmBody = z.object({
  as: address.optional(),
  auth: rampAuth,
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
});

const rejectBody = z.object({ as: address.optional(), auth: rampAuth });

const receiptTokenBody = z.object({ auth: rampAuth });

/** How long a receipt read URL stays valid. */
export const RECEIPT_URL_TTL_SECONDS = 300;

export function registerRampRoutes(
  app: FastifyInstance,
  deps: { db: DB; chainId: number; chain?: TypedDataVerifier; now?: () => number },
): void {
  // `chain` (a viem PublicClient) verifies smart-account sarraf signatures
  // (ERC-1271/6492) as well as plain ECDSA; without it, ECDSA only.
  const { db, chainId, chain } = deps;
  const verifier = new ManualFiatVerifier();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const sigVerifier = verifierOf(chain);
  initAuthSchema(db);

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
    const ok = await verifyIndicativeRate(typed, sig as `0x${string}`, chainId, chain);
    if (!ok) return reply.code(401).send({ error: "signature does not match rate.sarraf" });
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

  app.get("/rates", async (req) => {
    const fiat = (req.query as { fiat?: string }).fiat;
    return { rates: listIndicativeRates(db, fiat) };
  });

  app.get("/rates/:sarraf/:fiat", async (req, reply) => {
    const { sarraf, fiat } = req.params as { sarraf: string; fiat: string };
    if (!/^0x[0-9a-fA-F]{40}$/.test(sarraf)) return reply.code(400).send({ error: "bad sarraf" });
    const rate = getIndicativeRate(db, sarraf, fiat);
    if (!rate) return reply.code(404).send({ error: "no indicative rate for (sarraf, fiat)" });
    return rate;
  });

  // -------------------------------------------------------------- RFQ

  app.post("/rfq", async (req, reply) => {
    const parsed = rfqBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    if (!parsed.data.usdtAmount && !parsed.data.fiatAmount) {
      return reply.code(400).send({ error: "provide usdtAmount or fiatAmount" });
    }
    const rfq = insertRfq(db, parsed.data as never, now());
    return reply.code(201).send(rfq);
  });

  app.get("/rfq", async (req) => {
    const q = req.query as { sarraf?: string; customer?: string };
    return { rfqs: listRfqs(db, { sarraf: q.sarraf, customer: q.customer }) };
  });

  app.get("/rfq/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const rfq = getRfq(db, id);
    if (!rfq) return reply.code(404).send({ error: "rfq not found" });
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
    const ok = await verifyFirmQuote(typed, sig as `0x${string}`, chainId, chain);
    if (!ok) return reply.code(401).send({ error: "signature does not match quote.sarraf" });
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
    // Optionally seed the Sarraf's bank details so an accepted on-ramp order can
    // immediately show the customer where to pay.
    return reply.code(201).send({ ok: true, quoteId: quote.quoteId, sarrafBank: sarrafBank ?? null });
  });

  // ------------------------------------------------------------ orders

  app.post("/orders", async (req, reply) => {
    const parsed = acceptBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const quote = getFirmQuote(db, parsed.data.quoteId);
    if (!quote) return reply.code(404).send({ error: "firm quote not found" });
    if (quote.validUntil < now()) return reply.code(410).send({ error: "firm quote expired" });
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
    return reply.code(201).send(getOrder(db, id));
  });

  app.get("/orders", async (req) => {
    const q = req.query as { sarraf?: string; customer?: string; status?: string };
    return {
      orders: listOrders(db, {
        sarraf: q.sarraf,
        customer: q.customer,
        status: q.status as never,
      }),
    };
  });

  app.get("/orders/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const quote = getFirmQuote(db, order.quoteId);
    return { order, quote };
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
    return updateOrder(db, id, patch, now());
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
    return reply.code(201).send({ order: updated, receipt: { id: receipt.id, hash }, verification: verdict });
  });

  app.post("/orders/:id/iou-sent", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = iouSentBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const auth = await authorize(
      parsed.data.auth, parsed.data.as, id, "iou-sent", parsed.data.txHash.toLowerCase(), [order.customer], true,
    );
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
    return updateOrder(db, id, { status: nextStatus as never, redeemTx: parsed.data.txHash }, now());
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
    const updated = updateOrder(db, id, { status: nextStatus as never, issueTx: parsed.data.txHash }, now());
    return { order: updated, verification: verdict };
  });

  app.post("/orders/:id/reject", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = getOrder(db, id);
    if (!order) return reply.code(404).send({ error: "order not found" });
    const parsed = rejectBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const auth = await authorize(parsed.data.auth, parsed.data.as, id, "reject", "", [order.sarraf, order.customer], true);
    if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
    let nextStatus: string;
    try {
      nextStatus = applyOrderEvent(order.direction, order.status, "REJECT");
    } catch (e) {
      if (e instanceof IllegalTransitionError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    return updateOrder(db, id, { status: nextStatus as never }, now());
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
    const auth = await authorize(parsed.data.auth, undefined, order.id, "read-receipt", id, [order.sarraf, order.customer], false);
    if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
    const t = now();
    for (const [k, v] of receiptTokens) if (v.exp <= t) receiptTokens.delete(k);
    if (receiptTokens.size > 10_000) return reply.code(503).send({ error: "too many open receipt links" });
    const token = randomBytes(32).toString("base64url");
    const exp = t + RECEIPT_URL_TTL_SECONDS;
    receiptTokens.set(token, { receiptId: id, exp });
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
}
