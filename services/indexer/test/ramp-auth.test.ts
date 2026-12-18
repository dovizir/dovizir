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
import { openDb } from "../src/db.js";
import { initRampSchema } from "../src/ramp-store.js";
import { registerRampRoutes } from "../src/ramp-routes.js";

const CHAIN = 31337;
const NOW = 1_800_000_000;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const customer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const b64 = PNG.toString("base64");
const sha = (b: Buffer) => "0x" + createHash("sha256").update(b).digest("hex");

type Chain = { verifyTypedData: (x: any) => Promise<boolean> }; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(chain: Chain = { verifyTypedData: (x) => verifyTypedData(x) }, customerAddr: string = customer.address) {
  const db = openDb(":memory:");
  initRampSchema(db);
  const app = Fastify();
  const clock = { t: NOW };
  registerRampRoutes(app, { db, chainId: CHAIN, chain, now: () => clock.t });

  async function order(direction: "on-ramp" | "off-ramp" = "on-ramp") {
    const rfq = await app.inject({
      method: "POST", url: "/rfq",
      payload: { sarraf: sarraf.address, customer: customerAddr, direction, fiat: "IRR", usdtAmount: "1000000" },
    });
    const quote = {
      sarraf: sarraf.address, customer: customerAddr as `0x${string}`, direction,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const signature = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN));
    const q = await app.inject({
      method: "POST", url: `/rfq/${rfq.json().id}/quote`,
      payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature },
    });
    expect(q.statusCode).toBe(201);
    const o = await app.inject({ method: "POST", url: "/orders", payload: { quoteId: quote.quoteId } });
    expect(o.statusCode).toBe(201);
    return o.json().id as string;
  }
  return { app, clock, order };
}

async function auth(
  signer: PrivateKeyAccount, orderId: string, action: RampAuthAction, payload: string,
  opts: { party?: `0x${string}`; expiresAt?: number } = {},
) {
  const party = opts.party ?? signer.address;
  const expiresAt = opts.expiresAt ?? NOW + 300;
  const signature = await signer.signTypedData(
    buildRampActionTypedData({ party, orderId, action, payload, expiresAt: BigInt(expiresAt) }, CHAIN) as never,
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
  async function login(app: ReturnType<typeof setup>["app"], signer: PrivateKeyAccount, party = signer.address) {
    const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
    const signature = await signer.signTypedData(
      buildRampSessionTypedData({ party, purpose: "ramp-read", nonce }, CHAIN) as never,
    );
    return app.inject({ method: "POST", url: "/session", payload: { party, nonce, signature } });
  }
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
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce }, CHAIN) as never,
    );
    const body = { party: sarraf.address, nonce, signature };
    expect((await app.inject({ method: "POST", url: "/session", payload: body })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/session", payload: body })).statusCode).toBe(401);
    const foreign = (await setup().app.inject({ method: "POST", url: "/session/challenge" })).json().nonce; // another indexer's
    const sig2 = await sarraf.signTypedData(
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce: foreign }, CHAIN) as never,
    );
    expect((await app.inject({ method: "POST", url: "/session", payload: { party: sarraf.address, nonce: foreign, signature: sig2 } })).statusCode).toBe(401);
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
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce }, CHAIN) as never,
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
