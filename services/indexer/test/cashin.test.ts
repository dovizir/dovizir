// Shop cash-in: every limit, who may see and do what, settlement only from a
// matching transfer, and nothing at all with the flag off.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  buildCashInTypedData,
  cashInFiatAmount,
  cashInOrderPayload,
  cashInSettingsPayload,
  type CashInActionName,
} from "@dovizir/sdk";
import { deleteEventsFrom, openDb, upsertEvents } from "../src/db.js";
import { initRampSchema, upsertIndicativeRate } from "../src/ramp-store.js";
import { mountCashIn } from "../src/cashin-mount.js";
import { DAY, loadLimits, MAX_LIMITS, MONTH, ORDER_TTL_S, SETTLE_TTL_S, USD, type CashInOrder } from "../src/cashin.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const ZERO = "0x0000000000000000000000000000000000000000";

const key = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const sarraf = key(1);
const sarraf2 = key(2);
const shop = key(3); // member of sarraf, tier 2
const shop2 = key(4); // member of sarraf2, tier 2
const cust = key(5);
const cust2 = key(6);
const stranger = key(7); // not a member of anyone
const lo = (a: PrivateKeyAccount) => a.address.toLowerCase();

interface Options {
  env?: Record<string, string>;
}

function setup(opts: Options = {}) {
  const db = openDb(":memory:");
  initRampSchema(db);
  const clock = { t: 1_800_000_000 };
  const chain = {
    head: 100,
    sarrafOf: new Map<string, string>([
      [lo(shop), lo(sarraf)],
      [lo(shop2), lo(sarraf2)],
      [lo(cust), lo(sarraf2)],
      [lo(cust2), lo(sarraf)],
    ]),
    tier: new Map<string, number>([
      [lo(shop), 2],
      [lo(shop2), 2],
    ]),
    certified: new Set([lo(sarraf), lo(sarraf2)]),
    down: false,
  };
  const pushed: string[] = [];
  const app = Fastify();
  const cashin = mountCashIn(app, opts.env ?? { FEATURE_SHOP_CASH_IN: "1" }, {
    db,
    chainId: CHAIN,
    guard: GUARD,
    chain: { verifyTypedData: (x: any) => verifyTypedData(x) },
    now: () => clock.t,
    // The real session reader is ramp-routes' (tested in ramp-auth.test.ts).
    reader: (req) => (typeof req.headers["x-who"] === "string" ? req.headers["x-who"] : null),
    isCertified: (a) => chain.certified.has(a.toLowerCase()),
    sarrafOf: async (a) => {
      if (chain.down) throw new Error("rpc down");
      return chain.sarrafOf.get(a.toLowerCase()) ?? ZERO;
    },
    tierOf: async (a) => chain.tier.get(a.toLowerCase()) ?? 0,
    head: async () => chain.head,
    notify: (account, type) => void pushed.push(`${type}:${account}`),
    handleOf: (a) => (a === lo(shop) ? "corner-shop" : a === lo(cust) ? "sara" : null),
  });
  for (const s of [sarraf, sarraf2]) {
    upsertIndicativeRate(db, {
      sarraf: lo(s), fiat: "IRR", buyRate: "990000", sellRate: "1000000", minUsdt: "1", maxUsdt: "1000",
      effectiveFrom: 0, nonce: 1, signature: "0x", updatedAt: clock.t,
    });
  }

  const get = (url: string, who?: PrivateKeyAccount) =>
    app.inject({ method: "GET", url, headers: who ? { "x-who": lo(who) } : {} });
  const post = (url: string, who: PrivateKeyAccount | undefined, payload: object) =>
    app.inject({ method: "POST", url, headers: who ? { "x-who": lo(who) } : {}, payload });

  let n = 0;
  const sign = async (signer: PrivateKeyAccount, orderId: string, action: CashInActionName, payload: string, party = lo(signer)) => {
    const expiresAt = clock.t + 200 + (n++ % 300);
    const signature = await signer.signTypedData(
      buildCashInTypedData({ party: party as `0x${string}`, orderId, action, payload, expiresAt: BigInt(expiresAt) }, CHAIN, GUARD) as never,
    );
    return { expiresAt, signature };
  };

  async function enable(
    s = shop,
    by = sarraf,
    cfg: Partial<{ enabled: boolean; suspended: boolean; dailyLimit: string; commissionBps: number }> = {},
    signer = by,
  ) {
    const body = { enabled: true, suspended: false, dailyLimit: String(500n * USD), commissionBps: 0, ...cfg };
    return post("/cashin/shops", by, {
      shop: s.address,
      ...body,
      auth: await sign(signer, lo(s), "settings", cashInSettingsPayload(body), lo(by)),
    });
  }
  const create = (s: PrivateKeyAccount, usd: number, customer?: PrivateKeyAccount) =>
    post("/cashin/orders", s, { amount: String(BigInt(usd) * USD), ...(customer ? { customer: customer.address } : {}) });
  const amounts = (o: CashInOrder, customer: string) => cashInOrderPayload({ ...o, customer });
  const confirm = async (o: CashInOrder, who = cust) =>
    post(`/cashin/orders/${o.id}/confirm`, who, { auth: await sign(who, o.id, "confirm", amounts(o, lo(who))) });
  const cash = async (o: CashInOrder, who = shop, customer = cust) =>
    post(`/cashin/orders/${o.id}/cash-received`, who, { auth: await sign(who, o.id, "cash", amounts(o, lo(customer))) });
  const cancel = async (o: CashInOrder, who: PrivateKeyAccount) =>
    post(`/cashin/orders/${o.id}/cancel`, who, { auth: await sign(who, o.id, "cancel", "") });
  const dispute = async (o: CashInOrder, who: PrivateKeyAccount, reason = "not-sent") =>
    post(`/cashin/orders/${o.id}/dispute`, who, { auth: await sign(who, o.id, "dispute", reason), reason });
  const resolve = async (o: CashInOrder, who: PrivateKeyAccount) =>
    post(`/cashin/orders/${o.id}/resolve`, who, { auth: await sign(who, o.id, "resolve", "release") });

  let logs = 0;
  function transfer(from: PrivateKeyAccount, to: PrivateKeyAccount, usd: number | bigint, block = ++chain.head, tx?: string, logIndex = 0) {
    const value = typeof usd === "bigint" ? usd : BigInt(usd) * USD;
    const txHash = tx ?? `0x${(++logs).toString(16).padStart(64, "0")}`;
    upsertEvents(db, [
      {
        contract: "iouToken", event: "TransferSingle", blockNumber: block, blockTime: clock.t, logIndex, txHash,
        args: { operator: lo(from), from: lo(from), to: lo(to), id: "1", value: String(value) },
      },
    ]);
    cashin!.reconcile();
    return txHash;
  }
  const status = async (o: CashInOrder) => ((await get(`/cashin/orders/${o.id}`, shop)).json() as CashInOrder).status;

  /** A whole cash-in up to "cash received". */
  async function toCash(usd: number, customer = cust) {
    const r = await create(shop, usd, customer);
    expect(r.statusCode, r.body).toBe(201);
    const o = r.json() as CashInOrder;
    expect((await confirm(o, customer)).statusCode).toBe(200);
    expect((await cash(o, shop, customer)).statusCode).toBe(200);
    return o;
  }
  async function full(usd: number, customer = cust) {
    const o = await toCash(usd, customer);
    transfer(shop, customer, usd);
    expect(await status(o)).toBe("COMPLETED");
    return o;
  }
  return { app, db, clock, chain, pushed, cashin, get, post, sign, enable, create, confirm, cash, cancel, dispute, resolve, transfer, status, toCash, full };
}

const code = (r: { json: () => any }) => r.json().code;

describe("shop cash-in: people by @handle", () => {
  it("orders name the shop and the customer, for the screens", async () => {
    const s = setup();
    expect((await s.enable()).statusCode).toBeLessThan(300);
    const o = (await s.create(shop, 10, cust)).json();
    expect(o).toMatchObject({ shopHandle: "corner-shop", customerHandle: "sara" });
    expect((await s.get(`/cashin/orders/${o.id}`, cust)).json()).toMatchObject({ shopHandle: "corner-shop" });
    expect((await s.get("/cashin/orders?role=customer", cust)).json().orders[0]).toMatchObject({ customerHandle: "sara" });
  });
});

describe("shop cash-in: flag", () => {
  it.each([{}, { FEATURE_SHOP_CASH_IN: "0" }, { FEATURE_SHOP_CASH_IN: "" }, { FEATURE_SHOP_CASH_IN: "false" }])(
    "off (%j): every route is 404 and no table is created",
    async (env) => {
      const s = setup({ env: env as Record<string, string> });
      expect(s.cashin).toBeUndefined();
      for (const [method, url] of [
        ["GET", "/cashin/me"], ["GET", "/cashin/shops"], ["POST", "/cashin/shops"], ["GET", "/cashin/orders?role=shop"],
        ["POST", "/cashin/orders"], ["GET", "/cashin/orders/x"], ["POST", "/cashin/orders/x/confirm"],
        ["POST", "/cashin/orders/x/cash-received"], ["POST", "/cashin/orders/x/cancel"],
        ["POST", "/cashin/orders/x/dispute"], ["POST", "/cashin/orders/x/resolve"],
      ] as const) {
        const r = await s.app.inject({ method, url, headers: { "x-who": lo(shop) }, payload: method === "POST" ? {} : undefined });
        expect(r.statusCode, url).toBe(404);
      }
      expect(s.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'cashin%'").all()).toEqual([]);
    },
  );
});

describe("shop cash-in: rate and limits config", () => {
  it("rounds rials up and adds commission", () => {
    expect(cashInFiatAmount(40n * USD, "1000000", 0)).toBe(40_000_000n);
    expect(cashInFiatAmount(40n * USD, "1000000", 100)).toBe(40_400_000n);
    expect(cashInFiatAmount(1n, "1000000", 0)).toBe(1n);
    expect(cashInFiatAmount(USD, "605000.5", 0)).toBe(605_001n);
    for (const bad of ["0", "", "abc", "-1", "1e6"]) expect(cashInFiatAmount(USD, bad, 0)).toBeNull();
  });
  it("configuration can lower a limit, never raise it", () => {
    expect(loadLimits({})).toEqual(MAX_LIMITS);
    expect(loadLimits({ CASH_IN_PER_SALE_USD: "50", CASH_IN_SHOP_DAY_USD: "200" })).toEqual({ ...MAX_LIMITS, perSale: 50n * USD, shopDay: 200n * USD });
    expect(loadLimits({ CASH_IN_PER_SALE_USD: "101", CASH_IN_CUSTOMER_DAY_USD: "1000", CASH_IN_CUSTOMER_30D_USD: "x", CASH_IN_SHOP_DAY_USD: "-1" })).toEqual(MAX_LIMITS);
  });
  it("a lowered limit is enforced", async () => {
    const s = setup({ env: { FEATURE_SHOP_CASH_IN: "1", CASH_IN_PER_SALE_USD: "30" } });
    await s.enable();
    expect(code(await s.create(shop, 31, cust))).toBe("per-sale");
    expect((await s.create(shop, 30, cust)).statusCode).toBe(201);
  });
});

describe("shop cash-in: limits", () => {
  it("$100 a sale: 101 and 150 are refused, 100 is accepted; dust is refused", async () => {
    const s = setup();
    await s.enable();
    for (const usd of [101, 150]) expect(code(await s.create(shop, usd, cust))).toBe("per-sale");
    expect(code(await s.post("/cashin/orders", shop, { amount: "999999" }))).toBe("too-small");
    expect((await s.create(shop, 100, cust)).statusCode).toBe(201);
  });

  it("$100 per customer per day, split across shops and sarrafs", async () => {
    const s = setup();
    await s.enable();
    await s.enable(shop2, sarraf2);
    await s.full(60);
    expect(code(await s.create(shop2, 41, cust))).toBe("customer-day");
    expect((await s.create(shop2, 40, cust)).statusCode).toBe(201);
  });

  it("one unfinished order per customer, at any shop", async () => {
    const s = setup();
    await s.enable();
    await s.enable(shop2, sarraf2);
    expect((await s.create(shop, 10, cust)).statusCode).toBe(201);
    expect(code(await s.create(shop2, 10, cust))).toBe("customer-busy");
    expect(code(await s.create(shop, 10, cust))).toBe("customer-busy");
  });

  it("concurrent creations cannot overshoot the customer or the shop", async () => {
    const s = setup();
    await s.enable();
    await s.enable(shop2, sarraf2);
    const both = await Promise.all([s.create(shop, 60, cust), s.create(shop2, 60, cust), s.create(shop, 60, cust)]);
    expect(both.filter((r) => r.statusCode === 201)).toHaveLength(1);

    const t = setup();
    await t.enable(shop, sarraf, { dailyLimit: String(100n * USD) });
    const open = await Promise.all(Array.from({ length: 6 }, () => t.create(shop, 40)));
    expect(open.filter((r) => r.statusCode === 201)).toHaveLength(2);
    expect(open.filter((r) => r.statusCode === 422).map(code)).toEqual(Array(4).fill("shop-day"));
  });

  it("concurrent claims of open orders by one customer: one wins", async () => {
    const s = setup();
    await s.enable();
    await s.enable(shop2, sarraf2);
    const a = (await s.create(shop, 60)).json() as CashInOrder;
    const b = (await s.create(shop2, 60)).json() as CashInOrder;
    const r = await Promise.all([s.confirm(a), s.confirm(b)]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([200, 422]);
  });

  it("two customers claiming one QR: one wins", async () => {
    const s = setup();
    await s.enable();
    const o = (await s.create(shop, 20)).json() as CashInOrder;
    const r = await Promise.all([s.confirm(o, cust), s.confirm(o, cust2)]);
    expect(r.filter((x) => x.statusCode === 200)).toHaveLength(1);
  });

  it("$500 per shop per day, and the sarraf's lower limit", async () => {
    const s = setup();
    await s.enable();
    for (let i = 0; i < 5; i++) expect((await s.create(shop, 100)).statusCode).toBe(201);
    expect(code(await s.create(shop, 1))).toBe("shop-day");
    const t = setup();
    await t.enable(shop, sarraf, { dailyLimit: String(50n * USD) });
    await t.full(40);
    expect(code(await t.create(shop, 11, cust2))).toBe("shop-day");
    expect((await t.create(shop, 10, cust2)).statusCode).toBe(201);
    // A day later the completed one has left the window.
    t.clock.t += DAY + 1;
    expect((await t.create(shop, 50, cust2)).statusCode).toBe(201);
  });

  it("the sarraf cannot set more than the maximum or more than 1% commission", async () => {
    const s = setup();
    expect(code(await s.enable(shop, sarraf, { dailyLimit: String(501n * USD) }))).toBe("over-max");
    expect((await s.enable(shop, sarraf, { commissionBps: 101 })).statusCode).toBe(400);
  });

  it("$300 per 30 days, then the window slides", async () => {
    const s = setup();
    await s.enable();
    const start = s.clock.t;
    for (let i = 0; i < 3; i++) {
      await s.full(100);
      s.clock.t += DAY + 1;
    }
    expect(code(await s.create(shop, 1, cust))).toBe("customer-month");
    s.clock.t = start + MONTH - 5;
    expect(code(await s.create(shop, 1, cust))).toBe("customer-month");
    s.clock.t = start + MONTH + 5; // the first one is older than 30 days
    expect((await s.create(shop, 100, cust)).statusCode).toBe(201);
  });

  it("cancel releases the reservation; so does expiry", async () => {
    const s = setup();
    await s.enable(shop, sarraf, { dailyLimit: String(100n * USD) });
    const a = (await s.create(shop, 100, cust)).json() as CashInOrder;
    expect((await s.cancel(a, cust)).statusCode).toBe(200);
    const b = (await s.create(shop, 100, cust)).json() as CashInOrder;
    s.clock.t += ORDER_TTL_S - 1;
    expect(code(await s.create(shop, 100, cust2))).toBe("shop-day");
    s.clock.t += 1;
    expect((await s.create(shop, 100, cust)).statusCode).toBe(201);
    expect(await s.status(b)).toBe("EXPIRED");
    expect((await s.confirm(b)).statusCode).toBe(409);
  });

  it("confirming gives the shop a fresh window to take the cash", async () => {
    const s = setup();
    await s.enable();
    const o = (await s.create(shop, 10, cust)).json() as CashInOrder;
    s.clock.t += ORDER_TTL_S - 1;
    expect((await s.confirm(o)).statusCode).toBe(200);
    s.clock.t += ORDER_TTL_S - 1;
    expect((await s.cash(o)).statusCode).toBe(200);
  });

  it("after cash is received nothing is released: overdue goes to the sarraf", async () => {
    const s = setup();
    await s.enable(shop, sarraf, { dailyLimit: String(100n * USD) });
    const o = await s.toCash(100);
    expect((await s.cancel(o, shop)).statusCode).toBe(409);
    expect((await s.cancel(o, cust)).statusCode).toBe(409);
    s.clock.t += SETTLE_TTL_S + 1;
    expect(await s.status(o)).toBe("DISPUTED");
    expect(s.pushed).toContain(`desk-cashin:${lo(sarraf)}`);
    s.clock.t += 2 * DAY; // still held after the daily window: it is unfinished
    expect(code(await s.create(shop, 1, cust2))).toBe("shop-day");
    expect((await s.resolve(o, shop)).statusCode).toBe(403);
    expect((await s.resolve(o, sarraf)).statusCode).toBe(200);
    expect((await s.create(shop, 100, cust)).statusCode).toBe(201);
  });
});

describe("shop cash-in: eligibility", () => {
  it("only the sarraf's own tier-2 members, while the sarraf is certified", async () => {
    const s = setup();
    expect(code(await s.enable(shop2, sarraf))).toBe("not-your-member");
    s.chain.tier.set(lo(shop), 1);
    expect(code(await s.enable())).toBe("not-shop-tier");
    s.chain.tier.set(lo(shop), 2);
    s.chain.certified.delete(lo(sarraf));
    expect(code(await s.enable())).toBe("not-certified");
    s.chain.certified.add(lo(sarraf));
    expect((await s.enable()).statusCode).toBe(200);
  });

  it("is re-checked on-chain at every step, and fails closed", async () => {
    const s = setup();
    await s.enable();
    const o = (await s.create(shop, 10, cust)).json() as CashInOrder;
    s.chain.tier.set(lo(shop), 1);
    expect(code(await s.confirm(o))).toBe("not-shop-tier");
    s.chain.tier.set(lo(shop), 2);
    expect((await s.confirm(o)).statusCode).toBe(200);
    s.chain.sarrafOf.set(lo(shop), lo(sarraf2));
    expect(code(await s.cash(o))).toBe("not-enabled");
    s.chain.sarrafOf.set(lo(shop), lo(sarraf));
    s.chain.down = true;
    expect((await s.cash(o)).statusCode).toBe(503);
    expect((await s.create(shop, 10, cust2)).statusCode).toBe(503);
  });

  it("a shop not switched on or suspended cannot create, confirm or take cash", async () => {
    const s = setup();
    expect(code(await s.create(shop, 10, cust))).toBe("not-enabled");
    await s.enable();
    const o = (await s.create(shop, 10, cust)).json() as CashInOrder;
    expect((await s.enable(shop, sarraf, { suspended: true })).statusCode).toBe(200);
    expect(code(await s.confirm(o))).toBe("suspended");
    expect(code(await s.create(shop, 10, cust2))).toBe("suspended");
    // Switching off works even after the shop lost its tier.
    s.chain.tier.set(lo(shop), 0);
    s.clock.t += 1;
    expect((await s.enable(shop, sarraf, { enabled: false })).statusCode).toBe(200);
  });

  it("the customer must be a member, and not the shop or its sarraf", async () => {
    const s = setup();
    await s.enable();
    expect(code(await s.create(shop, 10, stranger))).toBe("customer-not-member");
    expect(code(await s.create(shop, 10, shop))).toBe("self");
    expect(code(await s.create(shop, 10, sarraf))).toBe("self");
  });

  it("needs a posted rate; commission is added to the sell rate and fixed on the order", async () => {
    const s = setup();
    await s.enable(shop, sarraf, { commissionBps: 100 });
    const o = (await s.create(shop, 40, cust)).json() as CashInOrder;
    expect([o.sellRate, o.commissionBps, o.fiatAmount]).toEqual(["1000000", 100, "40400000"]);
    s.db.prepare("DELETE FROM indicative_rates").run();
    expect(code(await s.create(shop, 10, cust2))).toBe("no-rate");
  });
});

describe("shop cash-in: authorisation", () => {
  it("nothing without a session", async () => {
    const s = setup();
    for (const url of ["/cashin/me", "/cashin/shops", "/cashin/orders?role=shop", "/cashin/orders/x"])
      expect((await s.get(url)).statusCode).toBe(401);
    expect((await s.post("/cashin/orders", undefined, { amount: "1000000" })).statusCode).toBe(401);
  });

  it("an outsider learns nothing and can do nothing (404)", async () => {
    const s = setup();
    await s.enable();
    await s.enable(shop2, sarraf2);
    const o = (await s.create(shop, 10, cust)).json() as CashInOrder;
    for (const who of [stranger, cust2, shop2, sarraf2]) {
      expect((await s.get(`/cashin/orders/${o.id}`, who)).statusCode).toBe(404);
      expect((await s.confirm(o, who)).statusCode).toBe(404);
      expect((await s.cancel(o, who)).statusCode).toBe(404);
      expect((await s.dispute(o, who)).statusCode).toBe(404);
      expect((await s.resolve(o, who)).statusCode).toBe(404);
      expect((await s.cash(o, who)).statusCode).toBe(404);
    }
    for (const role of ["shop", "customer", "sarraf"]) {
      expect((await s.get(`/cashin/orders?role=${role}`, stranger)).json().orders).toEqual([]);
    }
    expect((await s.get("/cashin/orders?role=sarraf", sarraf2)).json().orders).toEqual([]);
    expect((await s.get("/cashin/orders?role=sarraf", sarraf)).json().orders).toHaveLength(1);
    expect((await s.get("/cashin/shops", sarraf2)).json().shops.map((x: any) => x.shop)).toEqual([lo(shop2)]);
  });

  it("each party only its own step", async () => {
    const s = setup();
    await s.enable();
    const o = (await s.create(shop, 10, cust)).json() as CashInOrder;
    expect((await s.confirm(o, shop)).statusCode).toBe(403);
    expect((await s.cash(o, cust)).statusCode).toBe(403);
    expect((await s.cancel(o, sarraf)).statusCode).toBe(403);
    expect((await s.cash(o)).statusCode).toBe(409); // not confirmed yet
    const open = (await s.create(shop, 10)).json() as CashInOrder;
    expect((await s.confirm(open, shop)).statusCode).toBe(403);
    expect((await s.confirm(open, sarraf)).statusCode).toBe(403);
  });

  it("signatures: wrong signer, wrong amount, replay and another deployment are refused", async () => {
    const s = setup();
    expect((await s.enable(shop, sarraf, {}, stranger)).statusCode).toBe(401);
    await s.enable();
    const o = (await s.create(shop, 10, cust)).json() as CashInOrder;
    const url = `/cashin/orders/${o.id}/confirm`;
    const payload = cashInOrderPayload({ ...o, customer: lo(cust) });
    const wrongSigner = await s.sign(cust2, o.id, "confirm", payload, lo(cust));
    expect((await s.post(url, cust, { auth: wrongSigner })).statusCode).toBe(401);
    const otherAmount = await s.sign(cust, o.id, "confirm", cashInOrderPayload({ ...o, fiatAmount: "1", customer: lo(cust) }));
    expect((await s.post(url, cust, { auth: otherAmount })).statusCode).toBe(401);
    const good = await s.sign(cust, o.id, "confirm", payload);
    const foreign = await cust.signTypedData(
      buildCashInTypedData({ party: cust.address, orderId: o.id, action: "confirm", payload, expiresAt: BigInt(good.expiresAt) }, CHAIN, ZERO as `0x${string}`) as never,
    );
    expect((await s.post(url, cust, { auth: { ...good, signature: foreign } })).statusCode).toBe(401);
    expect((await s.post(url, cust, { auth: good })).statusCode).toBe(200);
    expect((await s.post(url, cust, { auth: good })).statusCode).toBe(409);
    const late = await s.sign(shop, o.id, "cash", payload);
    s.clock.t += 700;
    expect((await s.post(`/cashin/orders/${o.id}/cash-received`, shop, { auth: late })).statusCode).toBe(401);
  });

  it("an old 'enabled' signature cannot undo a later suspension", async () => {
    const s = setup();
    const body = { enabled: true, suspended: false, dailyLimit: String(100n * USD), commissionBps: 0 };
    const old = { shop: shop.address, ...body, auth: await s.sign(sarraf, lo(shop), "settings", cashInSettingsPayload(body)) };
    s.clock.t += 5;
    expect((await s.enable(shop, sarraf, { suspended: true })).statusCode).toBe(200);
    expect(code(await s.post("/cashin/shops", sarraf, old))).toBe("stale");
    expect((await s.get("/cashin/shops", sarraf)).json().shops[0].suspended).toBe(true);
  });

  it("/cashin/me shows only the caller's own usage", async () => {
    const s = setup();
    await s.enable();
    await s.full(40);
    expect((await s.get("/cashin/me", cust)).json()).toMatchObject({ customer: { usedDay: String(40n * USD) }, shop: null });
    expect((await s.get("/cashin/me", cust2)).json()).toMatchObject({ customer: { usedDay: "0" } });
    expect((await s.get("/cashin/me", shop)).json().shop).toMatchObject({ usedDay: String(40n * USD), sellRate: "1000000" });
  });
});

describe("shop cash-in: settlement", () => {
  it("completes only on the exact shop → customer → amount transfer after cash was received", async () => {
    const s = setup();
    await s.enable();
    s.transfer(shop, cust, 40); // an earlier, unrelated payment of the same amount
    const o = (await s.create(shop, 40, cust)).json() as CashInOrder;
    await s.confirm(o);
    s.transfer(shop, cust, 40); // sent before "cash received": not yet this order
    expect(await s.status(o)).toBe("CONFIRMED");
    await s.cash(o);
    s.transfer(shop, cust, 39);
    s.transfer(shop, cust, 41);
    s.transfer(shop, cust2, 40);
    s.transfer(cust, shop, 40);
    s.transfer(shop2, cust, 40);
    expect(await s.status(o)).toBe("CASH_RECEIVED");
    const tx = s.transfer(shop, cust, 40);
    const done = (await s.get(`/cashin/orders/${o.id}`, cust)).json() as CashInOrder;
    expect([done.status, done.settleTx]).toEqual(["COMPLETED", tx]);
    expect(s.pushed).toContain(`cashin:${lo(cust)}`);
  });

  it("one transfer settles only one order", async () => {
    const s = setup();
    await s.enable();
    const a = await s.toCash(40);
    const tx = s.transfer(shop, cust, 40);
    const block = s.chain.head;
    const b = await s.toCash(40);
    // Put the next order's floor below the used transfer: it still cannot take it.
    s.db.prepare("UPDATE cashin_orders SET min_block = ? WHERE id = ?").run(block - 1, b.id);
    s.cashin!.reconcile();
    expect(await s.status(a)).toBe("COMPLETED");
    expect(await s.status(b)).toBe("CASH_RECEIVED");
    s.transfer(shop, cust, 40, ++s.chain.head, tx, 1); // a second transfer in one bundle is its own
    expect(await s.status(b)).toBe("COMPLETED");
  });

  it("a reorg that removes the transfer takes the completion back; a re-mined one settles again", async () => {
    const s = setup();
    await s.enable();
    const o = await s.toCash(40);
    s.transfer(shop, cust, 40);
    const block = s.chain.head;
    deleteEventsFrom(s.db, BigInt(block));
    s.cashin!.reconcile();
    expect(await s.status(o)).toBe("CASH_RECEIVED");
    s.transfer(shop, cust, 40, block + 1);
    expect(await s.status(o)).toBe("COMPLETED");
  });

  it("a disputed order still completes when the transfer shows", async () => {
    const s = setup();
    await s.enable();
    const o = await s.toCash(40);
    expect((await s.dispute(o, cust)).statusCode).toBe(200);
    s.transfer(shop, cust, 40);
    expect(await s.status(o)).toBe("COMPLETED");
    expect((await s.resolve(o, sarraf)).statusCode).toBe(409);
  });

  it("a customer cannot reopen an order they cancelled themselves; one the shop cancelled they can", async () => {
    const s = setup();
    await s.enable();
    const a = (await s.create(shop, 40, cust)).json() as CashInOrder;
    await s.confirm(a);
    await s.cancel(a, cust);
    expect((await s.dispute(a, cust)).statusCode).toBe(409);
    const b = (await s.create(shop, 40, cust)).json() as CashInOrder;
    await s.confirm(b);
    await s.cancel(b, shop);
    expect((await s.dispute(b, cust)).statusCode).toBe(200);
  });

  it("a customer who paid but whose order expired can still raise it with the sarraf", async () => {
    const s = setup();
    await s.enable();
    const o = (await s.create(shop, 40, cust)).json() as CashInOrder;
    await s.confirm(o);
    s.clock.t += ORDER_TTL_S + 1;
    expect((await s.dispute(o, shop, "no-cash")).statusCode).toBe(409);
    expect((await s.dispute(o, cust)).statusCode).toBe(200);
    expect(await s.status(o)).toBe("DISPUTED");
    expect((await s.resolve(o, sarraf)).statusCode).toBe(200);
    expect((await s.dispute(o, cust)).statusCode).toBe(409); // closed by the sarraf
    // An order the customer never confirmed cannot be disputed.
    const p = (await s.create(shop, 40, cust)).json() as CashInOrder;
    expect((await s.dispute(p, cust)).statusCode).toBe(409);
  });
});
