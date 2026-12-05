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
