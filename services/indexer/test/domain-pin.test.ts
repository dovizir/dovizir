// Every off-chain signature is bound to ONE deployment: its EIP-712 domain
// carries chainId AND verifyingContract = the deployment's ProtocolGuard.
// A signature made for another guard (qa vs prod indexer on the same chain)
// or another chain is refused, per domain and per message type.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildDeskAccessTypedData,
  buildFirmQuoteTypedData,
  buildIndicativeRateTypedData,
  buildJoinRequestTypedData,
  buildRampActionTypedData,
  buildRampSessionTypedData,
  buildSarrafProfileUpdateTypedData,
  buildShopMarkTypedData,
  deploymentDomain,
  randomQuoteId,
} from "@dovizir/sdk";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { initRampSchema, insertOrder, insertRfq } from "../src/ramp-store.js";
import { registerRampRoutes } from "../src/ramp-routes.js";
import { initMembersSchema, registerMembersRoutes } from "../src/members.js";
import { registerAdminRoutes } from "../src/admin-routes.js";

const CHAIN = 31337;
const OTHER_CHAIN = 11142220;
const GUARD = "0x3333333333333333333333333333333333333333" as const;
const OTHER_GUARD = "0x4444444444444444444444444444444444444444" as const;
const NOW = 1_800_000_000;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const customer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const maintainer = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const chain = { verifyTypedData: (x: any) => verifyTypedData(x) }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** [label, wrong chainId, wrong guard]: one bad pin each. */
const WRONG: [string, number, `0x${string}`][] = [
  ["another deployment (verifyingContract)", CHAIN, OTHER_GUARD],
  ["another chain (chainId)", OTHER_CHAIN, GUARD],
];

function ramp() {
  const db = openDb(":memory:");
  initRampSchema(db);
  const app = Fastify();
  registerRampRoutes(app, { db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, isCertified: () => true });
  return { app, db };
}

function members() {
  const db = openDb(":memory:");
  initMembersSchema(db);
  const app = Fastify();
  registerMembersRoutes(app, { db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, sarrafOf: async () => sarraf.address, kycLevelOf: async () => 2 });
  return app;
}

describe("deploymentDomain (the one sdk helper)", () => {
  it("always pins chainId and verifyingContract", () => {
    expect(deploymentDomain("X", "2", CHAIN, GUARD)).toEqual({ name: "X", version: "2", chainId: CHAIN, verifyingContract: GUARD });
    for (const t of [
      buildIndicativeRateTypedData({ sarraf: sarraf.address, fiat: "IRR", buyRate: "1", sellRate: "1", minUsdt: "1", maxUsdt: "2", effectiveFrom: 1n, nonce: 1n }, CHAIN, GUARD),
      buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce: "n" }, CHAIN, GUARD),
      buildJoinRequestTypedData({ account: customer.address, sarraf: sarraf.address, name: "a", issuedAt: 1n }, CHAIN, GUARD),
      buildShopMarkTypedData({ sarraf: sarraf.address, member: customer.address, shop: true, issuedAt: 1n }, CHAIN, GUARD),
    ])
      expect(t.domain).toMatchObject({ chainId: CHAIN, verifyingContract: GUARD });
  });

  it("refuses a missing or malformed guard", () => {
    expect(() => deploymentDomain("X", "2", CHAIN, undefined as never)).toThrow();
    expect(() => deploymentDomain("X", "2", CHAIN, "0x12" as never)).toThrow();
    expect(() => deploymentDomain("X", "2", 0, GUARD)).toThrow();
  });
});

describe.each(WRONG)("a signature for %s is refused", (_label, wrongChain, wrongGuard) => {
  it("IndicativeRate (POST /rates)", async () => {
    const { app } = ramp();
    const rate = { sarraf: sarraf.address, fiat: "IRR", buyRate: "1", sellRate: "1", minUsdt: "1", maxUsdt: "10", effectiveFrom: BigInt(NOW), nonce: 1n };
    const post = async (c: number, g: `0x${string}`) =>
      app.inject({
        method: "POST", url: "/rates",
        payload: { rate: { ...rate, effectiveFrom: NOW, nonce: 1 }, signature: await sarraf.signTypedData(buildIndicativeRateTypedData(rate, c, g) as never) },
      });
    expect((await post(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await post(CHAIN, GUARD)).statusCode).toBe(201);
  });

  it("FirmQuote (POST /rfq/:id/quote)", async () => {
    const { app, db } = ramp();
    const rfq = insertRfq(db, { sarraf: sarraf.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1000000" }, NOW);
    const quote = {
      sarraf: sarraf.address, customer: customer.address, direction: "on-ramp" as const,
      usdtAmount: "1000000", fiatAmount: "1000", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const post = async (c: number, g: `0x${string}`) =>
      app.inject({
        method: "POST", url: `/rfq/${rfq.id}/quote`,
        payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature: await sarraf.signTypedData(buildFirmQuoteTypedData(quote, c, g) as never) },
      });
    expect((await post(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await post(CHAIN, GUARD)).statusCode).toBe(201);
  });

  it("RampSession (POST /session)", async () => {
    const { app } = ramp();
    const login = async (c: number, g: `0x${string}`) => {
      const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
      const signature = await customer.signTypedData(buildRampSessionTypedData({ party: customer.address, purpose: "ramp-read", nonce }, c, g) as never);
      return app.inject({ method: "POST", url: "/session", payload: { party: customer.address, nonce, signature } });
    };
    expect((await login(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await login(CHAIN, GUARD)).statusCode).toBe(200);
  });

  it("RampAction (POST /orders/:id/reject)", async () => {
    const { app, db } = ramp();
    const id = crypto.randomUUID();
    insertOrder(db, {
      id, quoteId: randomQuoteId(), sarraf: sarraf.address.toLowerCase(), customer: customer.address.toLowerCase(), direction: "on-ramp",
      fiat: "IRR", usdtAmount: "1", fiatAmount: "1", status: "QUOTED", createdAt: NOW, updatedAt: NOW,
    });
    const reject = async (c: number, g: `0x${string}`) => {
      const expiresAt = NOW + 300;
      const signature = await customer.signTypedData(
        buildRampActionTypedData({ party: customer.address, orderId: id, action: "reject", payload: "", expiresAt: BigInt(expiresAt) }, c, g) as never,
      );
      return app.inject({ method: "POST", url: `/orders/${id}/reject`, payload: { auth: { party: customer.address, expiresAt, signature } } });
    };
    expect((await reject(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await reject(CHAIN, GUARD)).statusCode).toBe(200);
  });

  it("JoinRequest (POST /members/join)", async () => {
    const app = members();
    const r = { account: customer.address, sarraf: sarraf.address, name: "Sara", issuedAt: BigInt(NOW) };
    const post = async (c: number, g: `0x${string}`) =>
      app.inject({
        method: "POST", url: "/members/join",
        payload: { request: { ...r, issuedAt: String(NOW) }, signature: await customer.signTypedData(buildJoinRequestTypedData(r, c, g) as never) },
      });
    expect((await post(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await post(CHAIN, GUARD)).statusCode).toBe(201);
  });

  it("DeskAccess (POST /members/queue)", async () => {
    const app = members();
    const a = { sarraf: sarraf.address, purpose: "members-queue" as const, issuedAt: BigInt(NOW) };
    const post = async (c: number, g: `0x${string}`) =>
      app.inject({
        method: "POST", url: "/members/queue",
        payload: { access: { ...a, issuedAt: String(NOW) }, signature: await sarraf.signTypedData(buildDeskAccessTypedData(a, c, g) as never) },
      });
    expect((await post(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await post(CHAIN, GUARD)).statusCode).toBe(200);
  });

  it("ShopMark (POST /members/shop)", async () => {
    const app = members();
    const m = { sarraf: sarraf.address, member: customer.address, shop: true, issuedAt: BigInt(NOW) };
    const post = async (c: number, g: `0x${string}`) =>
      app.inject({
        method: "POST", url: "/members/shop",
        payload: { mark: { ...m, issuedAt: NOW }, signature: await sarraf.signTypedData(buildShopMarkTypedData(m, c, g) as never) },
      });
    expect((await post(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await post(CHAIN, GUARD)).statusCode).toBe(201);
  });

  it("SarrafProfileUpdate (POST /admin/sarraf-profile)", async () => {
    const app = Fastify();
    const profilesPath = join(mkdtempSync(join(tmpdir(), "pin-")), "sarraf-profiles.json");
    registerAdminRoutes(app, { db: openDb(":memory:"), chainId: CHAIN, chain, guard: GUARD, profilesPath, maintainer: async () => maintainer.address, now: () => NOW });
    const u = { sarraf: sarraf.address, name: "X", logo: "", listed: true, issuedAt: BigInt(NOW) };
    const post = async (c: number, g: `0x${string}`) =>
      app.inject({
        method: "POST", url: "/admin/sarraf-profile",
        payload: { update: { ...u, issuedAt: NOW }, signature: await maintainer.signTypedData(buildSarrafProfileUpdateTypedData(u, c, g) as never) },
      });
    expect((await post(wrongChain, wrongGuard)).statusCode).toBe(401);
    expect((await post(CHAIN, GUARD)).statusCode).toBe(201);
  });
});

describe("weaker checks tightened", () => {
  it("a JoinRequest is single-use: a captured one cannot re-queue a dismissed entry", async () => {
    const app = members();
    const r = { account: customer.address, sarraf: sarraf.address, name: "Sara", issuedAt: BigInt(NOW) };
    const payload = { request: { ...r, issuedAt: String(NOW) }, signature: await customer.signTypedData(buildJoinRequestTypedData(r, CHAIN, GUARD) as never) };
    expect((await app.inject({ method: "POST", url: "/members/join", payload })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/members/join", payload })).statusCode).toBe(409);
  });

  it("a FirmQuote must match the RFQ's direction, and its quoteId answers one RFQ only", async () => {
    const { app, db } = ramp();
    const rfqOf = () => insertRfq(db, { sarraf: sarraf.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1" }, NOW);
    const signed = async (direction: "on-ramp" | "off-ramp", quoteId = randomQuoteId()) => {
      const q = { sarraf: sarraf.address, customer: customer.address, direction, usdtAmount: "1", fiatAmount: "1", validUntil: BigInt(NOW + 600), quoteId, nonce: 1n };
      return { quote: { ...q, validUntil: NOW + 600, nonce: 1 }, signature: await sarraf.signTypedData(buildFirmQuoteTypedData(q, CHAIN, GUARD) as never) };
    };
    expect((await app.inject({ method: "POST", url: `/rfq/${rfqOf().id}/quote`, payload: await signed("off-ramp") })).statusCode).toBe(400);
    const p = await signed("on-ramp");
    expect((await app.inject({ method: "POST", url: `/rfq/${rfqOf().id}/quote`, payload: p })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/rfq/${rfqOf().id}/quote`, payload: p })).statusCode).toBe(409);
  });
});
