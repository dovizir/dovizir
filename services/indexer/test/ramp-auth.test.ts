// Order actions and receipt reads need a RampAction signed by the acting
// party. A bare `as` address no longer opens anything.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createHash } from "node:crypto";
import {
  buildFirmQuoteTypedData,
  buildRampActionTypedData,
  buildRampSessionTypedData,
  randomQuoteId,
  rampBankPayload,
  type RampAuthAction,
} from "@dovizir/sdk";
import { openDb, upsertEvents } from "../src/db.js";
import { findTransfers } from "../src/activity.js";
import { getFirmQuote, getOrder, initRampSchema, insertOrder, insertRfq, listRfqs } from "../src/ramp-store.js";
import { MAX_OPEN_RFQS, OPEN_RFQ_WINDOW_SECONDS, ORDER_LATE_SECONDS, ORDER_PAY_WINDOW_SECONDS, registerRampRoutes } from "../src/ramp-routes.js";
import { registerTradeRoutes } from "../src/trade-routes.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const NOW = 1_800_000_000;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const customer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const b64 = PNG.toString("base64");
const sha = (b: Buffer) => "0x" + createHash("sha256").update(b).digest("hex");

type Chain = { verifyTypedData: (x: any) => Promise<boolean> }; // eslint-disable-line @typescript-eslint/no-explicit-any

const dbOf = new WeakMap<object, ReturnType<typeof openDb>>();
const setupDb = (app: object) => dbOf.get(app)!;

type IouCheck = { txHash: string; from: string; to: string; amount: bigint; since: number; notAfter?: number };
interface SetupOpts {
  sessionRate?: { burst: number; perSecond: number };
  /** Certified sarrafs (lower-case). Default: the test sarraf only. */
  certified?: Set<string>;
  verifyIouTransfer?: (q: IouCheck) => Promise<string | null>;
  mapCap?: number;
  findIouTransfers?: (q: { from: string; to: string; amount: bigint; since: number }) => string[];
}

function setup(
  chain: Chain = { verifyTypedData: (x) => verifyTypedData(x) },
  customerAddr: string = customer.address,
  opts: SetupOpts = {},
) {
  const db = openDb(":memory:");
  initRampSchema(db);
  const app = Fastify();
  const clock = { t: NOW };
  dbOf.set(app, db);
  const certified = opts.certified ?? new Set([sarraf.address.toLowerCase()]);
  registerRampRoutes(app, {
    db, chainId: CHAIN, guard: GUARD, chain, now: () => clock.t,
    sessionRate: opts.sessionRate,
    isCertified: (a) => certified.has(a.toLowerCase()),
    verifyIouTransfer: opts.verifyIouTransfer,
    findIouTransfers: opts.findIouTransfers,
    mapCap: opts.mapCap,
  });

  async function order(direction: "on-ramp" | "off-ramp" = "on-ramp") {
    // Fixture: the RFQ is seeded in the store (POST /rfq auth is tested below).
    const rfq = { json: () => insertRfq(db, { sarraf: sarraf.address, customer: customerAddr, direction, fiat: "IRR", usdtAmount: "1000000" }, clock.t) };
    const quote = {
      sarraf: sarraf.address, customer: customerAddr as `0x${string}`, direction,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const signature = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    const q = await app.inject({
      method: "POST", url: `/rfq/${rfq.json().id}/quote`,
      payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature },
    });
    expect(q.statusCode).toBe(201);
    // Fixture: the acceptance is seeded too (POST /orders auth is tested below).
    const fq = getFirmQuote(db, quote.quoteId)!;
    const id = crypto.randomUUID();
    insertOrder(db, {
      id, quoteId: fq.quoteId, sarraf: fq.sarraf, customer: fq.customer, direction: fq.direction, fiat: fq.fiat,
      usdtAmount: fq.usdtAmount, fiatAmount: fq.fiatAmount, status: "QUOTED", createdAt: clock.t, updatedAt: clock.t,
    });
    return id;
  }
  return { app, clock, order, db, certified };
}

async function login(app: ReturnType<typeof setup>["app"], signer: PrivateKeyAccount, party = signer.address, ip?: string) {
  const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge", remoteAddress: ip })).json();
  const signature = await signer.signTypedData(
    buildRampSessionTypedData({ party, purpose: "ramp-read", nonce }, CHAIN, GUARD) as never,
  );
  return app.inject({ method: "POST", url: "/session", payload: { party, nonce, signature }, remoteAddress: ip });
}

async function auth(
  signer: PrivateKeyAccount, orderId: string, action: RampAuthAction, payload: string,
  opts: { party?: `0x${string}`; expiresAt?: number } = {},
) {
  const party = opts.party ?? signer.address;
  const expiresAt = opts.expiresAt ?? NOW + 300;
  const signature = await signer.signTypedData(
    buildRampActionTypedData({ party, orderId, action, payload, expiresAt: BigInt(expiresAt) }, CHAIN, GUARD) as never,
  );
  return { party, expiresAt, signature };
}

const upload = async (signer: PrivateKeyAccount, id: string, blob = PNG, o: Parameters<typeof auth>[4] = {}) => ({
  mime: "image/png", dataBase64: blob.toString("base64"), auth: await auth(signer, id, "receipt", sha(blob), o),
});

describe("ramp order auth", () => {
  it("rejects an action without a signature (a bare `as` is not enough)", async () => {
    const { app, order } = setup();
    const id = await order();
    for (const [url, body] of [
      [`/orders/${id}/reject`, { as: sarraf.address }],
      [`/orders/${id}/confirm`, { as: sarraf.address }],
      [`/orders/${id}/receipt`, { as: customer.address, mime: "image/png", dataBase64: b64 }],
      [`/orders/${id}/bank`, { as: sarraf.address, sarrafBank: "IR00" }],
    ] as const) {
      expect((await app.inject({ method: "POST", url, payload: body })).statusCode).toBe(400);
    }
  });

  it("happy path: the customer uploads, the desk confirms", async () => {
    const { app, order } = setup();
    const id = await order();
    const bank = await app.inject({
      method: "POST", url: `/orders/${id}/bank`,
      payload: { sarrafBank: "IR00 1234", auth: await auth(sarraf, id, "bank", rampBankPayload({ sarrafBank: "IR00 1234" })) },
    });
    expect(bank.statusCode).toBe(200);
    expect(bank.json().sarrafBank).toBe("IR00 1234");
    const up = await app.inject({ method: "POST", url: `/orders/${id}/receipt`, payload: await upload(customer, id) });
    expect(up.statusCode).toBe(201);
    const c = await app.inject({ method: "POST", url: `/orders/${id}/confirm`, payload: { auth: await auth(sarraf, id, "confirm", "") } });
    expect(c.statusCode).toBe(200);
    expect(c.json().order.status).toBe("SETTLED");
  });

  it("wrong signer: a stranger signing in the desk's name is refused", async () => {
    const { app, order } = setup();
    const id = await order();
    const r = await app.inject({
      method: "POST", url: `/orders/${id}/reject`,
      payload: { auth: await auth(stranger, id, "reject", "", { party: sarraf.address }) },
    });
    expect(r.statusCode).toBe(401);
    // ...and a stranger signing as themselves is not a party.
    const s = await app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: await auth(stranger, id, "reject", "") } });
    expect(s.statusCode).toBe(403);
  });

  it("desk/customer confusion: the customer cannot confirm, the desk cannot upload the on-ramp receipt", async () => {
    const { app, order } = setup();
    const id = await order();
    await app.inject({ method: "POST", url: `/orders/${id}/receipt`, payload: await upload(customer, id) });
    const c = await app.inject({ method: "POST", url: `/orders/${id}/confirm`, payload: { auth: await auth(customer, id, "confirm", "") } });
    expect(c.statusCode).toBe(403);
    const id2 = await order();
    const u = await app.inject({ method: "POST", url: `/orders/${id2}/receipt`, payload: await upload(sarraf, id2) });
    expect(u.statusCode).toBe(403);
    // `as` naming someone else than the signer is refused outright.
    const m = await app.inject({
      method: "POST", url: `/orders/${id2}/reject`,
      payload: { as: customer.address, auth: await auth(sarraf, id2, "reject", "") },
    });
    expect(m.statusCode).toBe(400);
  });

  it("expired, and over-long lifetimes, are refused", async () => {
    const { app, clock, order } = setup();
    const id = await order();
    const a = await auth(sarraf, id, "reject", "");
    clock.t = NOW + 301;
    expect((await app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: a } })).statusCode).toBe(401);
    clock.t = NOW;
    const long = await auth(sarraf, id, "reject", "", { expiresAt: NOW + 3600 });
    expect((await app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: long } })).statusCode).toBe(401);
  });

  it("replay: an authorisation is single-use", async () => {
    const { app, order } = setup();
    const id = await order();
    const a = await auth(customer, id, "bank", rampBankPayload({ customerBank: "IR11" }));
    const body = { customerBank: "IR11", auth: a };
    expect((await app.inject({ method: "POST", url: `/orders/${id}/bank`, payload: body })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/orders/${id}/bank`, payload: body })).statusCode).toBe(409);
  });

  it("binding: another order, another action, or another payload does not verify", async () => {
    const { app, order } = setup();
    const a = await order();
    const b = await order();
    const forA = await auth(sarraf, a, "reject", "");
    expect((await app.inject({ method: "POST", url: `/orders/${b}/reject`, payload: { auth: forA } })).statusCode).toBe(401);
    const bankAuth = await auth(sarraf, a, "bank", rampBankPayload({ sarrafBank: "IR00" }));
    expect((await app.inject({ method: "POST", url: `/orders/${a}/reject`, payload: { auth: bankAuth } })).statusCode).toBe(401);
    // Same signature, different bank text: refused.
    const swapped = await app.inject({ method: "POST", url: `/orders/${a}/bank`, payload: { sarrafBank: "ATTACKER", auth: bankAuth } });
    expect(swapped.statusCode).toBe(401);
    // A receipt authorisation for one image cannot carry another.
    const good = await upload(customer, a);
    const evil = { ...good, dataBase64: Buffer.from("not the signed image").toString("base64") };
    expect((await app.inject({ method: "POST", url: `/orders/${a}/receipt`, payload: evil })).statusCode).toBe(401);
  });

  it("smart accounts: verification is delegated to the chain client (ERC-1271/6492)", async () => {
    const SMART = "0x1111111111111111111111111111111111111111";
    const MAGIC = "0x" + "ab".repeat(300); // a passkey-sized blob no EOA could produce
    const seen: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    const chain: Chain = {
      verifyTypedData: async (x) => {
        seen.push(x);
        if (x.address.toLowerCase() === SMART) return x.signature === MAGIC;
        return verifyTypedData(x);
      },
    };
    const { app, order } = setup(chain, SMART);
    const id = await order();
    const ok = await app.inject({
      method: "POST", url: `/orders/${id}/reject`,
      payload: { auth: { party: SMART, expiresAt: NOW + 300, signature: MAGIC } },
    });
    expect(ok.statusCode).toBe(200);
    const last = seen[seen.length - 1];
    expect(last.message).toMatchObject({ orderId: id, action: "reject", payload: "" });
    expect(last.domain.name).toBe("Dovizir Ramp Auth");
  });

  it("an RPC failure during verification fails closed", async () => {
    const flaky: Chain = {
      verifyTypedData: async (x) => {
        if (x.domain.name === "Dovizir Ramp Auth") throw new Error("rpc down");
        return verifyTypedData(x);
      },
    };
    const { app, order } = setup(flaky);
    const id = await order();
    const r = await app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: await auth(sarraf, id, "reject", "") } });
    expect(r.statusCode).toBe(401);
  });
});

describe("receipt reads", () => {
  async function withReceipt() {
    const s = setup();
    const id = await s.order();
    const up = await s.app.inject({ method: "POST", url: `/orders/${id}/receipt`, payload: await upload(customer, id) });
    return { ...s, id, receiptId: up.json().receipt.id as string };
  }

  it("the old ?as= link opens nothing", async () => {
    const { app, receiptId } = await withReceipt();
    const r = await app.inject({ method: "GET", url: `/receipts/${receiptId}?as=${sarraf.address}` });
    expect(r.statusCode).toBe(403);
  });

  it("a party trades a signature for a short-lived URL", async () => {
    const { app, clock, id, receiptId } = await withReceipt();
    const t = await app.inject({
      method: "POST", url: `/receipts/${receiptId}/token`,
      payload: { auth: await auth(sarraf, id, "read-receipt", receiptId) },
    });
    expect(t.statusCode).toBe(200);
    const img = await app.inject({ method: "GET", url: t.json().url });
    expect(img.statusCode).toBe(200);
    expect(img.rawPayload.equals(PNG)).toBe(true);
    expect(img.headers["cache-control"]).toBe("private, no-store");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    clock.t = NOW + 301;
    expect((await app.inject({ method: "GET", url: t.json().url })).statusCode).toBe(403);
  });

  it("strangers, wrong receipts and wrong orders get nothing", async () => {
    const { app, order, id, receiptId } = await withReceipt();
    const s = await app.inject({
      method: "POST", url: `/receipts/${receiptId}/token`,
      payload: { auth: await auth(stranger, id, "read-receipt", receiptId) },
    });
    expect(s.statusCode).toBe(403);
    const other = await order();
    const wrongOrder = await app.inject({
      method: "POST", url: `/receipts/${receiptId}/token`,
      payload: { auth: await auth(sarraf, other, "read-receipt", receiptId) },
    });
    expect(wrongOrder.statusCode).toBe(401);
    const ok = await app.inject({
      method: "POST", url: `/receipts/${receiptId}/token`,
      payload: { auth: await auth(customer, id, "read-receipt", receiptId) },
    });
    const token = new URL(ok.json().url, "http://x").searchParams.get("t");
    expect((await app.inject({ method: "GET", url: `/receipts/not-this-one?t=${token}` })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/receipts/${receiptId}?t=guess` })).statusCode).toBe(403);
  });
});

describe("private reads (session token)", () => {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  async function withBankedOrder() {
    const s = setup();
    const id = await s.order();
    await s.app.inject({
      method: "POST", url: `/orders/${id}/bank`,
      payload: { sarrafBank: "IR00 SECRET", auth: await auth(sarraf, id, "bank", rampBankPayload({ sarrafBank: "IR00 SECRET" })) },
    });
    return { ...s, id };
  }

  it("unauthenticated reads get no data at all", async () => {
    const { app, id } = await withBankedOrder();
    for (const url of [`/orders?sarraf=${sarraf.address}`, `/orders/${id}`, `/rfq?sarraf=${sarraf.address}`, "/orders"]) {
      const r = await app.inject({ method: "GET", url });
      expect(r.statusCode).toBe(401);
      expect(r.body).not.toContain("SECRET");
    }
    const bogus = await app.inject({ method: "GET", url: `/orders/${id}`, headers: bearer("made-up") });
    expect(bogus.statusCode).toBe(401);
  });

  it("one signature gives a token; the desk and the customer each read their own", async () => {
    const { app, id } = await withBankedOrder();
    const desk = (await login(app, sarraf)).json().token;
    const cust = (await login(app, customer)).json().token;
    const list = await app.inject({ method: "GET", url: `/orders?sarraf=${sarraf.address}`, headers: bearer(desk) });
    expect(list.statusCode).toBe(200);
    expect(list.json().orders[0].sarrafBank).toBe("IR00 SECRET");
    const mine = await app.inject({ method: "GET", url: `/orders`, headers: bearer(cust) });
    expect(mine.json().orders.map((o: { id: string }) => o.id)).toEqual([id]);
    expect((await app.inject({ method: "GET", url: `/orders/${id}`, headers: bearer(cust) })).statusCode).toBe(200);
    const rfqs = await app.inject({ method: "GET", url: `/rfq?customer=${customer.address}`, headers: bearer(cust) });
    expect(rfqs.json().rfqs).toHaveLength(1);
  });

  it("wrong party gets 403: a stranger's token, or listing as someone else", async () => {
    const { app, id } = await withBankedOrder();
    const other = (await login(app, stranger)).json().token;
    expect((await app.inject({ method: "GET", url: `/orders/${id}`, headers: bearer(other) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/orders?sarraf=${sarraf.address}`, headers: bearer(other) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/rfq?customer=${customer.address}`, headers: bearer(other) })).statusCode).toBe(403);
    const own = await app.inject({ method: "GET", url: `/orders`, headers: bearer(other) });
    expect(own.json().orders).toEqual([]);
    const cust = (await login(app, customer)).json().token;
    expect((await app.inject({ method: "GET", url: `/orders?sarraf=${sarraf.address}`, headers: bearer(cust) })).statusCode).toBe(403);
  });

  it("the session signature must be the party's and its nonce is single-use and local", async () => {
    const { app } = setup();
    expect((await login(app, stranger, sarraf.address)).statusCode).toBe(401);
    const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
    const signature = await sarraf.signTypedData(
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce }, CHAIN, GUARD) as never,
    );
    const body = { party: sarraf.address, nonce, signature };
    expect((await app.inject({ method: "POST", url: "/session", payload: body })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/session", payload: body })).statusCode).toBe(401);
    const foreign = (await setup().app.inject({ method: "POST", url: "/session/challenge" })).json().nonce; // another indexer's
    const sig2 = await sarraf.signTypedData(
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce: foreign }, CHAIN, GUARD) as never,
    );
    expect((await app.inject({ method: "POST", url: "/session", payload: { party: sarraf.address, nonce: foreign, signature: sig2 } })).statusCode).toBe(401);
  });

  it("nobody signs in as the zero address, though the chain's validator says yes to it", async () => {
    // viem's on-chain validator compares ecrecover's answer with the signer, and a broken signature recovers to zero.
    const { app } = setup({ verifyTypedData: async (x) => BigInt(x.address) === 0n });
    const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
    const body = { party: `0x${"00".repeat(20)}`, nonce, signature: `0x${"00".repeat(64)}1b` };
    expect((await app.inject({ method: "POST", url: "/session", payload: body })).statusCode).toBe(401);
  });

  it("tokens and challenges expire", async () => {
    const { app, clock, id } = await withBankedOrder();
    const token = (await login(app, sarraf)).json().token;
    clock.t = NOW + 1799;
    expect((await app.inject({ method: "GET", url: `/orders/${id}`, headers: bearer(token) })).statusCode).toBe(200);
    clock.t = NOW + 1800;
    expect((await app.inject({ method: "GET", url: `/orders/${id}`, headers: bearer(token) })).statusCode).toBe(401);
    const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
    clock.t += 301;
    const signature = await sarraf.signTypedData(
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce }, CHAIN, GUARD) as never,
    );
    expect((await app.inject({ method: "POST", url: "/session", payload: { party: sarraf.address, nonce, signature } })).statusCode).toBe(401);
  });

  it("a session opens receipt links without a second signature, for parties only", async () => {
    const s = setup();
    const id = await s.order();
    const up = await s.app.inject({ method: "POST", url: `/orders/${id}/receipt`, payload: await upload(customer, id) });
    const receiptId = up.json().receipt.id;
    const desk = (await login(s.app, sarraf)).json().token;
    const t = await s.app.inject({ method: "POST", url: `/receipts/${receiptId}/token`, headers: bearer(desk), payload: {} });
    expect(t.statusCode).toBe(200);
    expect((await s.app.inject({ method: "GET", url: t.json().url })).statusCode).toBe(200);
    const other = (await login(s.app, stranger)).json().token;
    expect((await s.app.inject({ method: "POST", url: `/receipts/${receiptId}/token`, headers: bearer(other), payload: {} })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: `/receipts/${receiptId}/token`, payload: {} })).statusCode).toBe(401);
  });
});

describe("POST /rfq needs the customer's session", () => {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const body = (who: string = customer.address) => ({
    sarraf: sarraf.address, customer: who, direction: "on-ramp", fiat: "IRR", usdtAmount: "1000000",
  });

  it("unauthenticated -> 401, someone else's name -> 403, own -> 201", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "POST", url: "/rfq", payload: body() })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/rfq", payload: body(), headers: bearer("nope") })).statusCode).toBe(401);
    const mine = (await login(app, stranger)).json().token;
    expect((await app.inject({ method: "POST", url: "/rfq", payload: body(), headers: bearer(mine) })).statusCode).toBe(403);
    const cust = (await login(app, customer)).json().token;
    const ok = await app.inject({ method: "POST", url: "/rfq", payload: body(customer.address.toLowerCase()), headers: bearer(cust) });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().customer).toBe(customer.address.toLowerCase());
  });

  it(`at most ${MAX_OPEN_RFQS} open RFQs per customer; answered or stale ones stop counting`, async () => {
    const { app, clock } = setup();
    const cust = (await login(app, customer)).json().token;
    const file = () => app.inject({ method: "POST", url: "/rfq", payload: body(), headers: bearer(cust) });
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_RFQS; i++) {
      const r = await file();
      expect(r.statusCode).toBe(201);
      ids.push(r.json().id);
    }
    expect((await file()).statusCode).toBe(429);
    // Another customer is unaffected.
    const other = (await login(app, stranger)).json().token;
    expect((await app.inject({ method: "POST", url: "/rfq", payload: body(stranger.address), headers: bearer(other) })).statusCode).toBe(201);
    // The desk answers one: a slot frees up.
    const quote = {
      sarraf: sarraf.address, customer: customer.address, direction: "on-ramp" as const,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const signature = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    const q = await app.inject({
      method: "POST", url: `/rfq/${ids[0]}/quote`,
      payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature },
    });
    expect(q.statusCode).toBe(201);
    expect((await file()).statusCode).toBe(201);
    expect((await file()).statusCode).toBe(429);
    // Unanswered RFQs older than the window no longer count.
    clock.t = NOW + OPEN_RFQ_WINDOW_SECONDS + 1;
    const fresh = (await login(app, customer)).json().token;
    expect((await app.inject({ method: "POST", url: "/rfq", payload: body(), headers: bearer(fresh) })).statusCode).toBe(201);
  });

  it("amounts are short digit strings and the body is small: nobody can store megabytes", async () => {
    const { app, db } = setup();
    const cust = (await login(app, customer)).json().token;
    const file = async (extra: object) =>
      (await app.inject({ method: "POST", url: "/rfq", payload: { ...body(), ...extra }, headers: bearer(cust) })).statusCode;
    expect(await file({ usdtAmount: "1".repeat(500_000) })).toBe(413);
    for (const bad of ["1".repeat(31), "-1", "1.5", "0x10", "abc"]) {
      expect(await file({ usdtAmount: bad })).toBe(400);
      expect(await file({ usdtAmount: undefined, fiatAmount: bad })).toBe(400);
    }
    expect(listRfqs(db, {})).toHaveLength(0);
    expect(await file({ usdtAmount: "1".repeat(30) })).toBe(201);
    expect(await file({ usdtAmount: undefined, fiatAmount: "1".repeat(30) })).toBe(201);
  });

  it("the bank text sent with an acceptance is capped like the one of /orders/:id/bank", async () => {
    const { app } = setup();
    const cust = (await login(app, customer)).json().token;
    const accept = async (customerBank: string) =>
      (await app.inject({ method: "POST", url: "/orders", payload: { quoteId: randomQuoteId(), customerBank }, headers: bearer(cust) })).statusCode;
    expect(await accept("x".repeat(501))).toBe(400);
    expect(await accept("x".repeat(500))).toBe(404); // well-formed, but no such quote
  });
});

describe("session minting is rate limited per IP", () => {
  it("challenge + session share one bucket per IP, refill over time, other IPs unaffected", async () => {
    const { app, clock } = setup(undefined, undefined, { sessionRate: { burst: 4, perSecond: 0.5 } });
    const A = "203.0.113.7";
    expect((await login(app, customer, customer.address, A)).statusCode).toBe(200); // 2 tokens
    expect((await login(app, stranger, stranger.address, A)).statusCode).toBe(200); // 2 tokens
    const ch = await app.inject({ method: "POST", url: "/session/challenge", remoteAddress: A });
    expect(ch.statusCode).toBe(429);
    expect(Number(ch.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    const s = await app.inject({ method: "POST", url: "/session", remoteAddress: A, payload: {} });
    expect(s.statusCode).toBe(429); // limited before any parsing / signature work
    // A different IP has its own bucket.
    expect((await login(app, customer, customer.address, "198.51.100.9")).statusCode).toBe(200);
    // 4 s later: 2 tokens back.
    clock.t += 4;
    expect((await login(app, customer, customer.address, A)).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/session/challenge", remoteAddress: A })).statusCode).toBe(429);
  });

  it("the default budget allows a burst of real sign-ins, then refuses", async () => {
    const { app } = setup();
    let ok = 0;
    for (let i = 0; i < 70; i++) {
      const r = await app.inject({ method: "POST", url: "/session/challenge", remoteAddress: "192.0.2.1" });
      if (r.statusCode === 200) ok++;
      else expect(r.statusCode).toBe(429);
    }
    expect(ok).toBe(60);
  });
});

describe("P2P routes are not served (cut from v1)", () => {
  function trade(p2p?: boolean) {
    const db = openDb(":memory:");
    initRampSchema(db);
    const app = Fastify();
    registerTradeRoutes(app, { db, chainId: CHAIN, guard: GUARD, p2p, isCertified: () => true });
    return app;
  }
  const probes = [
    ["GET", `/p2p/receipts/1?as=${customer.address}`],
    ["GET", "/p2p/orders"],
    ["GET", "/p2p/orders/1"],
    ["POST", "/p2p/orders/1/bank"],
    ["POST", "/p2p/orders/1/receipt"],
    ["POST", "/p2p/orders/1/notes"],
  ] as const;

  it("every /p2p route 404s by default, while the ramp is served", async () => {
    const app = trade();
    for (const [method, url] of probes) {
      expect((await app.inject({ method, url, payload: method === "POST" ? {} : undefined })).statusCode, url).toBe(404);
    }
    expect((await app.inject({ method: "GET", url: "/rates" })).statusCode).toBe(200);
  });

  it("they only exist when explicitly enabled", async () => {
    const app = trade(true);
    await app.ready();
    expect(app.hasRoute({ method: "GET", url: "/p2p/receipts/:id" })).toBe(true);
    expect(trade().hasRoute({ method: "GET", url: "/p2p/receipts/:id" })).toBe(false);
  });
});

describe("phishing desk: uncertified keys get nowhere", () => {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  // The attacker is a fresh key; `stranger` plays it. `customer` is the victim.
  const attacker = stranger;

  it("the full exploit chain fails at every step", async () => {
    const { app } = setup();
    // 1. Post a rate: refused, and the board never lists it.
    const rate = {
      sarraf: attacker.address, fiat: "IRR", buyRate: "1", sellRate: "1", minUsdt: "1", maxUsdt: "10",
      effectiveFrom: BigInt(NOW), nonce: 1n,
    };
    const { buildIndicativeRateTypedData } = await import("@dovizir/sdk");
    const rsig = await attacker.signTypedData(buildIndicativeRateTypedData(rate, CHAIN, GUARD) as never);
    const posted = await app.inject({
      method: "POST", url: "/rates",
      payload: { rate: { ...rate, effectiveFrom: NOW, nonce: 1 }, signature: rsig },
    });
    expect(posted.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/rates" })).json().rates).toHaveLength(0);
    // An uncertified sarraf has no rate: answered null (no 404 noise in browsers).
    const att0 = await app.inject({ method: "GET", url: `/rates/${attacker.address}/IRR` });
    expect(att0.statusCode).toBe(200);
    expect(att0.json()).toBeNull();

    // 2. File an RFQ naming the victim: needs the victim's session.
    const rfqBody = { sarraf: attacker.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1000000" };
    expect((await app.inject({ method: "POST", url: "/rfq", payload: rfqBody })).statusCode).toBe(401);
    const att = (await login(app, attacker)).json().token;
    expect((await app.inject({ method: "POST", url: "/rfq", payload: rfqBody, headers: bearer(att) })).statusCode).toBe(403);
    // Even the victim, lured to the attacker's desk, cannot open an RFQ with it.
    const vic = (await login(app, customer)).json().token;
    expect((await app.inject({ method: "POST", url: "/rfq", payload: rfqBody, headers: bearer(vic) })).statusCode).toBe(403);

    // 3. Quote + 4. accept an RFQ that somehow exists (seeded): both refused.
    const seeded = insertRfq(setupDb(app), rfqBody as never, NOW);
    const quote = {
      sarraf: attacker.address, customer: customer.address, direction: "on-ramp" as const,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const qsig = await attacker.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    const q = await app.inject({
      method: "POST", url: `/rfq/${seeded.id}/quote`,
      payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature: qsig },
    });
    expect(q.statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/orders", payload: { quoteId: quote.quoteId }, headers: bearer(att) })).statusCode).toBe(404);
    // 5. The victim's order list stays empty: no "pay to ATTACKER IBAN".
    expect((await app.inject({ method: "GET", url: "/orders", headers: bearer(vic) })).json().orders).toHaveLength(0);
  });

  it("POST /orders: only the quoted customer, by session, with a certified sarraf", async () => {
    const { app, certified } = setup();
    const vic = (await login(app, customer)).json().token;
    const rfq = await app.inject({
      method: "POST", url: "/rfq", headers: bearer(vic),
      payload: { sarraf: sarraf.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1000000" },
    });
    expect(rfq.statusCode).toBe(201);
    const quote = {
      sarraf: sarraf.address, customer: customer.address, direction: "on-ramp" as const,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const qsig = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    expect((await app.inject({
      method: "POST", url: `/rfq/${rfq.json().id}/quote`,
      payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature: qsig },
    })).statusCode).toBe(201);
    const accept = (h?: Record<string, string>) =>
      app.inject({ method: "POST", url: "/orders", payload: { quoteId: quote.quoteId }, headers: h });
    expect((await accept()).statusCode).toBe(401);
    const desk = (await login(app, sarraf)).json().token;
    expect((await accept(bearer(desk))).statusCode).toBe(403); // the sarraf cannot accept for the customer
    certified.delete(sarraf.address.toLowerCase());
    expect((await accept(bearer(vic))).statusCode).toBe(403); // decertified meanwhile
    certified.add(sarraf.address.toLowerCase());
    expect((await accept(bearer(vic))).statusCode).toBe(201);
  });

  it("a certified sarraf's rate is posted and listed; it vanishes on decertification", async () => {
    const { app, certified } = setup();
    const rate = {
      sarraf: sarraf.address, fiat: "IRR", buyRate: "1", sellRate: "1", minUsdt: "1", maxUsdt: "10",
      effectiveFrom: BigInt(NOW), nonce: 1n,
    };
    const { buildIndicativeRateTypedData } = await import("@dovizir/sdk");
    const sig = await sarraf.signTypedData(buildIndicativeRateTypedData(rate, CHAIN, GUARD) as never);
    expect((await app.inject({ method: "POST", url: "/rates", payload: { rate: { ...rate, effectiveFrom: NOW, nonce: 1 }, signature: sig } })).statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: "/rates" })).json().rates).toHaveLength(1);
    certified.clear();
    expect((await app.inject({ method: "GET", url: "/rates" })).json().rates).toHaveLength(0);
  });

  it("a rate that is not a plain number is refused, however well signed", async () => {
    const { app } = setup();
    const { buildIndicativeRateTypedData } = await import("@dovizir/sdk");
    let nonce = 0;
    const send = async (over: { buyRate?: string; sellRate?: string }) => {
      const rate = { sarraf: sarraf.address, fiat: "IRR", buyRate: "2900000", sellRate: "2920000", minUsdt: "1", maxUsdt: "10", ...over };
      const sig = await sarraf.signTypedData(buildIndicativeRateTypedData({ ...rate, effectiveFrom: BigInt(NOW), nonce: BigInt(++nonce) }, CHAIN, GUARD) as never);
      return (await app.inject({ method: "POST", url: "/rates", payload: { rate: { ...rate, effectiveFrom: NOW, nonce }, signature: sig } })).statusCode;
    };
    for (const bad of ["2,920,000", "x", "", "-1", "0x10", "1e6", "1.", ".5", "1.2.3", " 1", "1\n", "9".repeat(16)]) {
      expect(await send({ sellRate: bad }), bad).toBe(400);
      expect(await send({ buyRate: bad }), bad).toBe(400);
    }
    expect(await send({ sellRate: "2920000.50" })).toBe(201);
  });
});

describe("a firm quote is single-use over HTTP", () => {
  it("one signed quote binds once, however its quoteId is spelled", async () => {
    const { app, db } = setup();
    const token = (await login(app, customer)).json().token;
    const quoteId: `0x${string}` = `0x${"ab".repeat(32)}`;
    const quote = {
      sarraf: sarraf.address, customer: customer.address, direction: "on-ramp" as const,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId, nonce: 1n,
    };
    const signature = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    const post = (id: string) => {
      const rfq = insertRfq(db, { sarraf: sarraf.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1000000" }, NOW);
      return app.inject({
        method: "POST", url: `/rfq/${rfq.id}/quote`,
        payload: { quote: { ...quote, quoteId: id, validUntil: NOW + 600, nonce: 1 }, signature },
      });
    };
    const accept = (id: string) =>
      app.inject({ method: "POST", url: "/orders", payload: { quoteId: id }, headers: { authorization: `Bearer ${token}` } });
    // The signature covers the 32 bytes, so every spelling is the same quote.
    const upper = `0x${"AB".repeat(32)}`;
    const mixed = `0x${"aB".repeat(32)}`;
    expect((await post(upper)).statusCode).toBe(201);
    for (const id of [upper, quoteId, mixed]) expect((await post(id)).statusCode, id).toBe(409);
    expect((await accept(mixed)).statusCode).toBe(201);
    for (const id of [upper, quoteId, mixed]) expect((await accept(id)).statusCode, id).toBe(409);
  });
});

describe("off-ramp IOU report is verified on-chain", () => {
  const TX = "0x" + "aa".repeat(32);
  const TX2 = "0x" + "bb".repeat(32);

  it("a fake hash is refused; a verified one moves to IOU_SENT once; the customer can no longer reject", async () => {
    const seen: IouCheck[] = [];
    const { app, order } = setup(undefined, undefined, {
      verifyIouTransfer: async (q) => (seen.push(q), q.txHash === TX ? null : "no IOU transfer"),
    });
    const id = await order("off-ramp");
    const report = async (h: string, oid = id) =>
      app.inject({ method: "POST", url: `/orders/${oid}/iou-sent`, payload: { txHash: h, auth: await auth(customer, oid, "iou-sent", h) } });
    expect((await report(TX2)).statusCode).toBe(422);
    const ok = await report(TX);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe("IOU_SENT");
    expect(seen[1]).toMatchObject({ from: customer.address.toLowerCase(), to: sarraf.address.toLowerCase(), amount: 1000000n, since: NOW - 60 });
    // The same tx cannot pay a second order.
    const id2 = await order("off-ramp");
    expect((await report(TX, id2)).statusCode).toBe(409);
    // Customer reject after IOU_SENT: refused; the sarraf still may.
    expect((await app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: await auth(customer, id, "reject", "") } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: await auth(sarraf, id, "reject", "") } })).statusCode).toBe(200);
  });

  it("a member reports without a hash: the indexed transfer is found, each pays one order, and the customer never sees it", async () => {
    let indexed: string[] = [];
    let tries = 0;
    const { app, order, db } = setup(undefined, undefined, {
      verifyIouTransfer: async () => null,
      findIouTransfers: () => indexed,
    });
    const report = async (oid: string) =>
      app.inject({ method: "POST", url: `/orders/${oid}/iou-sent`, payload: { auth: await auth(customer, oid, "iou-sent", "", { expiresAt: NOW + 300 - ++tries }) } });
    const id = await order("off-ramp");
    expect((await report(id)).statusCode).toBe(422); // nothing seen yet
    indexed = [TX];
    const ok = await report(id);
    expect(ok.json()).toMatchObject({ status: "IOU_SENT" });
    expect(ok.body).not.toContain(TX);
    expect((db.prepare("SELECT redeem_tx AS t FROM ramp_orders WHERE id = ?").get(id) as { t: string }).t).toBe(TX);
    expect((await report(await order("off-ramp"))).statusCode).toBe(422); // already used
  });

  it("without a verifier IOU reports are refused", async () => {
    const { app, order } = setup();
    const id = await order("off-ramp");
    const r = await app.inject({ method: "POST", url: `/orders/${id}/iou-sent`, payload: { txHash: TX, auth: await auth(customer, id, "iou-sent", TX) } });
    expect(r.statusCode).toBe(503);
  });
});

describe("session cap refuses instead of evicting", () => {
  it("live sessions survive a flood; new ones get 503 until some expire", async () => {
    const { app, clock } = setup(undefined, undefined, { mapCap: 2 });
    const a = (await login(app, customer, customer.address, "10.0.0.1")).json().token;
    expect((await login(app, sarraf, sarraf.address, "10.0.0.2")).statusCode).toBe(200);
    expect((await login(app, stranger, stranger.address, "10.0.0.3")).statusCode).toBe(503);
    // The first user's session is still alive.
    expect((await app.inject({ method: "GET", url: "/orders", headers: { authorization: `Bearer ${a}` } })).statusCode).toBe(200);
    clock.t += 1801;
    expect((await login(app, stranger, stranger.address, "10.0.0.3")).statusCode).toBe(200);
  });
});

describe("an accepted firm price ends", () => {
  const TX = "0x" + "aa".repeat(32);
  const LATE = ORDER_PAY_WINDOW_SECONDS + ORDER_LATE_SECONDS;
  const accepted = async (direction: "on-ramp" | "off-ramp", minedAt = NOW) => {
    // The stub stands for server.ts: a transfer mined after `notAfter` is refused.
    const s = setup(undefined, undefined, {
      verifyIouTransfer: async (q) => (q.notAfter !== undefined && minedAt > q.notAfter ? "sent too late" : null),
    });
    const id = await s.order(direction);
    const signed = { expiresAt: NOW + LATE + 300 };
    return {
      ...s, id,
      receipt: async () => s.app.inject({ method: "POST", url: `/orders/${id}/receipt`, payload: await upload(customer, id, PNG, signed) }),
      report: async () => s.app.inject({ method: "POST", url: `/orders/${id}/iou-sent`, payload: { txHash: TX, auth: await auth(customer, id, "iou-sent", TX, signed) } }),
    };
  };

  it("both parties read the deadline on the order", async () => {
    const { app, id } = await accepted("on-ramp");
    for (const who of [customer, sarraf]) {
      const headers = { authorization: `Bearer ${(await login(app, who)).json().token}` };
      expect((await app.inject({ method: "GET", url: `/orders/${id}`, headers })).json().order.payBy).toBe(NOW + ORDER_PAY_WINDOW_SECONDS);
    }
  });

  it("cash-in: a receipt is taken until the deadline and refused after it", async () => {
    const inTime = await accepted("on-ramp");
    inTime.clock.t = NOW + LATE;
    expect((await inTime.receipt()).statusCode).toBe(201);
    const late = await accepted("on-ramp");
    late.clock.t = NOW + LATE + 1;
    expect((await late.receipt()).statusCode).toBe(410);
    expect(getOrder(late.db, late.id)).toMatchObject({ status: "QUOTED", receiptId: undefined });
  });

  it("cash-out: the time of the transfer counts, not the time of the report", async () => {
    const late = await accepted("off-ramp", NOW + LATE + 1);
    late.clock.t = NOW + LATE + 2;
    expect((await late.report()).statusCode).toBe(422);
    expect(getOrder(late.db, late.id)!.status).toBe("QUOTED");
    const inTime = await accepted("off-ramp", NOW + 60);
    inTime.clock.t = NOW + LATE + 2;
    expect((await inTime.report()).json().status).toBe("IOU_SENT");
  });

  it("findTransfers skips a transfer mined after the deadline", () => {
    const { db } = setup();
    const args = { from: customer.address, to: sarraf.address, value: "5" };
    upsertEvents(db, [100, 200].map((t) => ({
      contract: "iouToken", event: "TransferSingle", blockNumber: t, blockTime: t, logIndex: 0, txHash: `0x${t}`, args,
    })) as never);
    expect(findTransfers(db, { from: customer.address, to: sarraf.address, amount: 5n, since: 50, until: 150 })).toEqual(["0x100"]);
  });
});

describe("a request that names only the local amount", () => {
  const ask = async (body: object) => {
    const { app } = setup();
    const token = (await login(app, customer)).json().token;
    const res = await app.inject({
      method: "POST", url: "/rfq", headers: { authorization: `Bearer ${token}` },
      payload: { sarraf: sarraf.address, customer: customer.address, direction: "off-ramp", fiat: "TRY", ...body },
    });
    return { app, token, res };
  };
  const answer = async (app: ReturnType<typeof setup>["app"], id: string, usdtAmount: string) => {
    const quote = {
      sarraf: sarraf.address, customer: customer.address, direction: "off-ramp" as const,
      usdtAmount, fiatAmount: "35000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const signature = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    return app.inject({
      method: "POST", url: `/rfq/${id}/quote`, payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature },
    });
  };

  it("reaches the sarraf as asked, and is answered with the hawala it takes", async () => {
    const { app, token, res } = await ask({ fiatAmount: "35000" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ fiat: "TRY", fiatAmount: "35000", status: "pending" });
    expect(res.json().usdtAmount).toBeUndefined();
    const id = res.json().id;
    expect((await answer(app, id, "0")).statusCode).toBe(400); // a price without hawala is no price
    expect((await answer(app, id, "855370000")).statusCode).toBe(201);
    const got = await app.inject({ method: "GET", url: `/rfq/${id}`, headers: { authorization: `Bearer ${token}` } });
    expect(got.json().quote).toMatchObject({ usdtAmount: "855370000", fiatAmount: "35000" });
  });

  it("must be a whole number above zero", async () => {
    for (const fiatAmount of ["0", "-1", "35.5", "abc", ""]) expect((await ask({ fiatAmount })).res.statusCode, fiatAmount).toBe(400);
    for (const usdtAmount of ["0", "1.5", "abc"]) expect((await ask({ usdtAmount })).res.statusCode, usdtAmount).toBe(400);
  });
});
