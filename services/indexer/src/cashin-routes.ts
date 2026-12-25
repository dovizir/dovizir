/**
 * Shop cash-in REST surface. Mounted only with FEATURE_SHOP_CASH_IN (otherwise
 * every path here is a plain 404). Every route needs a read session; state
 * changes also need a CashInAction signature (sdk/cashin.ts), except creating
 * an order, for which the shop's session is enough (no money and no cash moves
 * until both sides sign).
 *
 *   GET  /cashin/me                     my limits, and my shop setup if I am one
 *   GET  /cashin/shops                  the sarraf's shops
 *   POST /cashin/shops                  the sarraf switches / limits a shop (signed)
 *   GET  /cashin/orders?role=           mine as shop | customer | sarraf
 *   GET  /cashin/orders/:id             a party (or, until claimed, whoever holds the id)
 *   POST /cashin/orders                 the shop: amount, and the customer if scanned
 *   POST /cashin/orders/:id/confirm     customer: the exact amounts (claims an open order)
 *   POST /cashin/orders/:id/cash-received   shop: cash is in hand, now send
 *   POST /cashin/orders/:id/cancel      shop or customer, before cash-received
 *   POST /cashin/orders/:id/dispute     shop or customer → the sarraf
 *   POST /cashin/orders/:id/resolve     the sarraf closes a disputed order
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  buildCashInTypedData,
  CASH_IN_MAX_TTL_SECONDS,
  cashInFiatAmount,
  cashInOrderPayload,
  cashInSettingsPayload,
  type CashInActionName,
  type TypedDataVerifier,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { Notifier } from "./push.js";
import { consumeOnce, initAuthSchema, verifierOf, verifySigned } from "./auth.js";
import { getIndicativeRate } from "./ramp-store.js";
import { tokenBucket } from "./rate-limit.js";
import {
  activeOrderOf,
  customerRefusal,
  DAY,
  getCashIn,
  getShop,
  initCashInSchema,
  insertCashIn,
  LATE_DISPUTE_S,
  listCashIns,
  listShops,
  MAX_COMMISSION_BPS,
  MIN_SALE,
  MONTH,
  ORDER_TTL_S,
  patchCashIn,
  reconcileCashIns,
  sweep,
  upsertShop,
  used,
  type CashInOrder,
  type Limits,
} from "./cashin.js";

export const CASH_IN_FIAT = "IRR";

export interface CashInDeps {
  db: DB;
  chainId: number;
  guard: string;
  chain?: TypedDataVerifier;
  limits: Limits;
  now?: () => number;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  isCertified: (sarraf: string) => boolean | Promise<boolean>;
  /** MemberRegistry.sarrafOf on-chain (zero address = not a member). Throw = unknown, refused. */
  sarrafOf: (account: string) => Promise<string>;
  /** KycRegistry.tierOf on-chain. */
  tierOf: (account: string) => Promise<number>;
  /** The account's @handle: what the other side of an order is shown. */
  handleOf?: (account: string) => string | null;
  /** The chain head, uncached: only transfers mined after it can settle an order. */
  head: () => Promise<number>;
  notify?: Notifier;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uint = z.string().regex(/^\d{1,18}$/);
const auth = z.object({
  expiresAt: z.number().int().positive(),
  signature: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/),
});
const createBody = z.object({ amount: uint, customer: address.optional() }).strict();
const signedBody = z.object({ auth });
const disputeBody = z.object({ auth, reason: z.enum(["not-sent", "no-cash", "wrong-amount", "other"]) });
const settingsBody = z.object({
  auth,
  shop: address,
  enabled: z.boolean(),
  suspended: z.boolean(),
  dailyLimit: uint,
  commissionBps: z.number().int().min(0).max(MAX_COMMISSION_BPS),
});

class Refusal extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
const refuse = (status: number, code: string, message: string) => new Refusal(status, code, message);

export function registerCashInRoutes(app: FastifyInstance, deps: CashInDeps): { reconcile: () => void } {
  const { db, chainId, limits } = deps;
  const guard = deps.guard as `0x${string}`;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const verifier = verifierOf(deps.chain);
  initAuthSchema(db);
  initCashInSchema(db);
  const writes = tokenBucket({ burst: 40, perSecond: 0.2, now });

  const notify: Notifier = (...a) => {
    try {
      deps.notify?.(...a);
    } catch {
      /* push is best effort */
    }
  };
  const tell = (o: CashInOrder, except: string) => {
    for (const who of [o.shop, o.customer]) if (who && who !== except) notify(who, "cashin", o.id);
  };
  const expire = () => {
    for (const o of sweep(db, now())) notify(o.sarraf, "desk-cashin", o.id);
  };

  /** Screens show the other side by @handle: the app never prints an address. */
  const named = (x: unknown): unknown => {
    if (!x || typeof x !== "object") return x;
    const o = x as Record<string, unknown>;
    const handle = (a: unknown) => (typeof a === "string" ? (deps.handleOf?.(a) ?? null) : null);
    if (Array.isArray(o.orders)) return { ...o, orders: o.orders.map(named) };
    if (Array.isArray(o.shops)) return { ...o, shops: o.shops.map(named) };
    if (typeof o.shop === "string") return { ...o, shopHandle: handle(o.shop), customerHandle: handle(o.customer) };
    return o;
  };

  /** A route: session first, expiry applied, refusals as {error, code}. */
  function route(
    method: "get" | "post",
    url: string,
    handler: (who: string, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
  ) {
    app[method](url, async (req, reply) => {
      const who = deps.reader(req);
      if (!who) return reply.code(401).send({ error: "sign in first", code: "session" });
      try {
        if (method === "post" && !writes(who).ok) throw refuse(429, "slow-down", "too many requests, retry later");
        expire();
        const out = await handler(who, req, reply);
        return out === reply ? out : named(out);
      } catch (e) {
        if (e instanceof Refusal) return reply.code(e.status).send({ error: e.message, code: e.code });
        throw e;
      }
    });
  }

  function body<T>(schema: z.ZodType<T>, req: FastifyRequest): T {
    const r = schema.safeParse(req.body);
    if (!r.success) throw refuse(400, "bad-request", r.error.issues[0]?.message ?? "bad request");
    return r.data;
  }

  /** The message is rebuilt from the server's own record; single-use. */
  async function signed(who: string, a: z.infer<typeof auth>, orderId: string, action: CashInActionName, payload: string) {
    const t = now();
    if (a.expiresAt <= t || a.expiresAt - t > CASH_IN_MAX_TTL_SECONDS)
      throw refuse(401, "expired-signature", "authorisation expired or too long-lived");
    const typed = buildCashInTypedData(
      { party: who as `0x${string}`, orderId, action, payload, expiresAt: BigInt(a.expiresAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(verifier, who, typed, a.signature)))
      throw refuse(401, "signature", "signature does not match");
    if (!consumeOnce(db, typed, a.expiresAt, now())) throw refuse(409, "replayed", "authorisation already used");
  }

  /** Chain reads fail closed. */
  async function onChain<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch {
      throw refuse(503, "chain-unavailable", "could not check the chain, retry");
    }
  }
  const sponsorOf = async (a: string) => (await onChain(() => deps.sarrafOf(a))).toLowerCase();

  /** A shop this sarraf may run cash-in through: its own member, KYC tier 2, sarraf certified. */
  async function requireEligible(shop: string, sarraf: string) {
    if ((await sponsorOf(shop)) !== sarraf) throw refuse(403, "not-your-member", "not this sarraf's member");
    if ((await onChain(() => deps.tierOf(shop))) < 2) throw refuse(403, "not-shop-tier", "the shop needs KYC level 2 (shop)");
    if (!(await onChain(async () => deps.isCertified(sarraf)))) throw refuse(403, "not-certified", "not a certified sarraf");
  }

  /** The shop's current sarraf and a switched-on, not suspended setup. */
  async function requireOpenShop(shop: string) {
    const sarraf = await sponsorOf(shop);
    const cfg = sarraf === ZERO ? undefined : getShop(db, shop, sarraf);
    if (!cfg?.enabled) throw refuse(403, "not-enabled", "cash-in is not switched on for this shop");
    if (cfg.suspended) throw refuse(403, "suspended", "cash-in is suspended for this shop");
    await requireEligible(shop, sarraf);
    return cfg;
  }

  async function requireMember(customer: string, o: { shop: string; sarraf: string }) {
    if (customer === o.shop || customer === o.sarraf) throw refuse(403, "self", "the shop or sarraf cannot be the customer");
    if ((await sponsorOf(customer)) === ZERO)
      throw refuse(403, "customer-not-member", "the customer must be an approved member of a sarraf");
  }

  const limitError = {
    "per-sale": "over the limit for one sale",
    "shop-day": "over the shop's daily limit",
    "customer-day": "the customer has reached the daily cash-in limit",
    "customer-month": "the customer has reached the 30-day cash-in limit",
    "customer-busy": "the customer has an unfinished cash-in",
  } as const;
  const limit = (code: keyof typeof limitError) => refuse(422, code, limitError[code]);

  function theOrder(req: FastifyRequest): CashInOrder {
    const o = getCashIn(db, (req.params as { id: string }).id);
    if (!o) throw refuse(404, "not-found", "order not found");
    return o;
  }
  /** 404 (not 403) to outsiders: an order id tells them nothing. */
  function party(o: CashInOrder, who: string, allowed: ("shop" | "customer" | "sarraf")[]) {
    const role = who === o.shop ? "shop" : who === o.customer ? "customer" : who === o.sarraf ? "sarraf" : null;
    if (!role) throw refuse(404, "not-found", "order not found");
    if (!allowed.includes(role)) throw refuse(403, "not-allowed", "not allowed for this party");
  }
  const inState = (o: CashInOrder, ...states: CashInOrder["status"][]) => {
    const fresh = getCashIn(db, o.id)!;
    if (!states.includes(fresh.status)) throw refuse(409, "state", `the order is ${fresh.status}`);
    return fresh;
  };

  route("get", "/cashin/me", async (who) => {
    const t = now();
    const sarraf = await sponsorOf(who).catch(() => ZERO);
    const cfg = sarraf === ZERO ? undefined : getShop(db, who, sarraf);
    const rate = cfg ? getIndicativeRate(db, sarraf, CASH_IN_FIAT) : undefined;
    return {
      fiat: CASH_IN_FIAT,
      limits: {
        perSale: String(limits.perSale),
        customerDay: String(limits.customerDay),
        customerMonth: String(limits.customerMonth),
        shopDay: String(limits.shopDay),
      },
      customer: {
        usedDay: String(used(db, "customer", who, DAY, t)),
        usedMonth: String(used(db, "customer", who, MONTH, t)),
      },
      shop: cfg?.enabled
        ? {
            sarraf,
            suspended: cfg.suspended,
            dailyLimit: cfg.dailyLimit,
            commissionBps: cfg.commissionBps,
            usedDay: String(used(db, "shop", who, DAY, t)),
            sellRate: rate?.sellRate ?? null,
          }
        : null,
    };
  });

  route("get", "/cashin/shops", async (who) => {
    const t = now();
    return { shops: listShops(db, who).map((s) => ({ ...s, usedDay: String(used(db, "shop", s.shop, DAY, t)) })) };
  });

  route("post", "/cashin/shops", async (who, req) => {
    const b = body(settingsBody, req);
    const shop = b.shop.toLowerCase();
    const daily = BigInt(b.dailyLimit);
    if (daily > limits.shopDay) throw refuse(422, "over-max", "daily limit above the maximum");
    // Switching off or suspending must work even if the shop left or lost its tier.
    const stopping = (!b.enabled || b.suspended) && !!getShop(db, shop, who);
    if (!stopping) await requireEligible(shop, who);
    await signed(who, b.auth, shop, "settings", cashInSettingsPayload(b));
    const ok = upsertShop(
      db,
      {
        shop,
        sarraf: who,
        enabled: b.enabled,
        suspended: b.suspended,
        dailyLimit: String(daily),
        commissionBps: b.commissionBps,
        updatedAt: now(),
      },
      b.auth.expiresAt,
    );
    if (!ok) throw refuse(409, "stale", "a newer setting is already stored");
    return getShop(db, shop, who);
  });

  route("get", "/cashin/orders", async (who, req) => {
    const role = z.enum(["shop", "customer", "sarraf"]).safeParse((req.query as { role?: string }).role);
    if (!role.success) throw refuse(400, "bad-request", "role must be shop, customer or sarraf");
    return { orders: listCashIns(db, role.data, who) };
  });

  route("get", "/cashin/orders/:id", async (who, req) => {
    const o = theOrder(req);
    // Until a customer claims it, the random id (shown as the shop's QR) is the key.
    if (!(o.customer === null && o.status === "PENDING")) party(o, who, ["shop", "customer", "sarraf"]);
    return o;
  });

  route("post", "/cashin/orders", async (who, req, reply) => {
    const b = body(createBody, req);
    const amount = BigInt(b.amount);
    if (amount < MIN_SALE) throw refuse(422, "too-small", "amount too small");
    if (amount > limits.perSale) throw limit("per-sale");
    const cfg = await requireOpenShop(who);
    const customer = b.customer?.toLowerCase() ?? null;
    if (customer) await requireMember(customer, cfg);
    const rate = getIndicativeRate(db, cfg.sarraf, CASH_IN_FIAT);
    const fiatAmount = rate ? cashInFiatAmount(amount, rate.sellRate, cfg.commissionBps) : null;
    if (!rate || fiatAmount === null) throw refuse(422, "no-rate", "the sarraf has not posted a toman rate");
    const id = randomUUID();
    // Check and reserve with no await in between: concurrent creations cannot overshoot.
    db.transaction(() => {
      const t = now();
      const own = getShop(db, who, cfg.sarraf)!;
      if (!own.enabled || own.suspended) throw refuse(403, "suspended", "cash-in is suspended for this shop");
      const shopCap = BigInt(own.dailyLimit) < limits.shopDay ? BigInt(own.dailyLimit) : limits.shopDay;
      if (used(db, "shop", who, DAY, t) + amount > shopCap) throw limit("shop-day");
      const no = customer && customerRefusal(db, customer, amount, limits, t);
      if (no) throw limit(no);
      insertCashIn(
        db,
        {
          id,
          sarraf: cfg.sarraf,
          shop: who,
          customer,
          amount: String(amount),
          fiat: CASH_IN_FIAT,
          sellRate: rate.sellRate,
          commissionBps: cfg.commissionBps,
          fiatAmount: String(fiatAmount),
        },
        t,
      );
    }).immediate();
    if (customer) notify(customer, "cashin", id);
    return reply.code(201).send(named(getCashIn(db, id)));
  });

  route("post", "/cashin/orders/:id/confirm", async (who, req) => {
    const o = theOrder(req);
    if (o.customer !== null) party(o, who, ["customer"]);
    else if (who === o.shop || who === o.sarraf) throw refuse(403, "self", "the shop or sarraf cannot be the customer");
    const b = body(signedBody, req);
    inState(o, "PENDING");
    const cfg = await requireOpenShop(o.shop);
    if (cfg.sarraf !== o.sarraf) throw refuse(409, "state", "the shop changed sarraf");
    await requireMember(who, o);
    const minBlock = await onChain(deps.head);
    await signed(who, b.auth, o.id, "confirm", cashInOrderPayload({ ...o, customer: who }));
    db.transaction(() => {
      const t = now();
      const fresh = inState(o, "PENDING");
      if (fresh.expiresAt <= t) throw refuse(409, "state", "the order expired");
      if (fresh.customer !== null && fresh.customer !== who) throw refuse(404, "not-found", "order not found");
      // Claiming the shop's QR is where this customer's limits are reserved.
      const no = fresh.customer === null && customerRefusal(db, who, BigInt(fresh.amount), limits, t);
      if (no) throw limit(no);
      // A full window again from here, so cash is not handed over for an order about to lapse.
      patchCashIn(db, o.id, { status: "CONFIRMED", customer: who, confirmedAt: t, expiresAt: t + ORDER_TTL_S, minBlock }, t);
    }).immediate();
    tell(getCashIn(db, o.id)!, who);
    return getCashIn(db, o.id);
  });

  route("post", "/cashin/orders/:id/cash-received", async (who, req) => {
    const o = theOrder(req);
    party(o, who, ["shop"]);
    const b = body(signedBody, req);
    inState(o, "CONFIRMED");
    const cfg = await requireOpenShop(who);
    if (cfg.sarraf !== o.sarraf) throw refuse(409, "state", "the shop changed sarraf");
    const minBlock = await onChain(deps.head);
    await signed(who, b.auth, o.id, "cash", cashInOrderPayload({ ...o, customer: o.customer! }));
    const t = now();
    if (inState(o, "CONFIRMED").expiresAt <= t) throw refuse(409, "state", "the order expired");
    patchCashIn(db, o.id, { status: "CASH_RECEIVED", cashAt: t, minBlock }, t);
    tell(o, who);
    return getCashIn(db, o.id);
  });

  route("post", "/cashin/orders/:id/cancel", async (who, req) => {
    const o = theOrder(req);
    party(o, who, ["shop", "customer"]);
    const b = body(signedBody, req);
    inState(o, "PENDING", "CONFIRMED");
    await signed(who, b.auth, o.id, "cancel", "");
    inState(o, "PENDING", "CONFIRMED");
    patchCashIn(db, o.id, { status: "CANCELLED", cancelledBy: who }, now());
    tell(o, who);
    return getCashIn(db, o.id);
  });

  /** May `who` send this order to the sarraf now? */
  function requireDisputable(o: CashInOrder, who: string) {
    const fresh = getCashIn(db, o.id)!;
    if (fresh.status === "CONFIRMED" || fresh.status === "CASH_RECEIVED") return;
    // Cash handed over, but the shop never pressed "received" (or cancelled).
    const late =
      (fresh.status === "CANCELLED" || fresh.status === "EXPIRED") &&
      who === fresh.customer &&
      fresh.cancelledBy !== who &&
      fresh.confirmedAt !== null &&
      fresh.resolvedAt === null &&
      now() - fresh.confirmedAt <= LATE_DISPUTE_S;
    if (!late) throw refuse(409, "state", `the order is ${fresh.status}`);
    if (activeOrderOf(db, who, fresh.id)) throw limit("customer-busy");
  }

  route("post", "/cashin/orders/:id/dispute", async (who, req) => {
    const o = theOrder(req);
    party(o, who, ["shop", "customer"]);
    const b = body(disputeBody, req);
    requireDisputable(o, who);
    await signed(who, b.auth, o.id, "dispute", b.reason);
    requireDisputable(o, who);
    patchCashIn(db, o.id, { status: "DISPUTED", disputedBy: who, disputeReason: b.reason }, now());
    notify(o.sarraf, "desk-cashin", o.id);
    tell(o, who);
    return getCashIn(db, o.id);
  });

  route("post", "/cashin/orders/:id/resolve", async (who, req) => {
    const o = theOrder(req);
    party(o, who, ["sarraf"]);
    const b = body(signedBody, req);
    inState(o, "DISPUTED");
    await signed(who, b.auth, o.id, "resolve", "release");
    inState(o, "DISPUTED");
    patchCashIn(db, o.id, { status: "CANCELLED", cancelledBy: who, resolvedAt: now() }, now());
    tell(o, who);
    return getCashIn(db, o.id);
  });

  return {
    reconcile: () => {
      for (const o of reconcileCashIns(db, now()).completed) {
        if (o.customer) notify(o.customer, "cashin", o.id);
        notify(o.shop, "cashin", o.id);
      }
      expire();
    },
  };
}
