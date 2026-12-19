// Review F5 (2026-12-05): a replayed OLD signed rate must not overwrite a newer one.
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { initRampSchema, upsertIndicativeRate, listIndicativeRates } from "../src/ramp-store.js";

const rec = (nonce: number, sellRate: string) => ({
  sarraf: "0x00000000000000000000000000000000000000aa",
  fiat: "IRR",
  buyRate: "590000",
  sellRate,
  minUsdt: "10",
  maxUsdt: "2000",
  effectiveFrom: 1_700_000_000 + nonce,
  nonce,
  signature: "0x" + "11".repeat(65),
  updatedAt: 1,
});

describe("indicative rate nonce is monotonic", () => {
  it("accepts increasing nonces and refuses a replay or an equal nonce", () => {
    const d = openDb(":memory:");
    initRampSchema(d);
    expect(upsertIndicativeRate(d, rec(1, "600000"))).toBe(true);
    expect(upsertIndicativeRate(d, rec(2, "650000"))).toBe(true);
    expect(upsertIndicativeRate(d, rec(1, "600000"))).toBe(false); // replay of the old one
    expect(upsertIndicativeRate(d, rec(2, "999999"))).toBe(false); // same nonce
    expect(listIndicativeRates(d, "IRR")[0]!.sellRate).toBe("650000");
  });
});

describe("GET /rates/:sarraf/:fiat — no rate yet is null, not a 404", () => {
  it("answers 200 null for a desk that has not posted, then the rate once it has", async () => {
    const { default: Fastify } = await import("fastify");
    const { registerRampRoutes } = await import("../src/ramp-routes.js");
    const d = openDb(":memory:");
    initRampSchema(d);
    const app = Fastify();
    registerRampRoutes(app, { db: d, chainId: 31337, guard: "0x3333333333333333333333333333333333333333", chain: { verifyTypedData: async () => true }, isCertified: async () => true, now: () => 1 });
    const url = `/rates/${rec(1, "600000").sarraf}/IRR`;
    const none = await app.inject({ method: "GET", url });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toBeNull();
    upsertIndicativeRate(d, rec(1, "600000"));
    const some = await app.inject({ method: "GET", url });
    expect(some.json().sellRate).toBe("600000");
  });
});
