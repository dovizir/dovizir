import { describe, it, expect } from "vitest";
import { cashOutBreakdown, deskSuggestedFiat, fiatEquivalent, formatLocaleNumber, pickSarraf } from "./ramp";

const SARRAF_A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SARRAF_B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const USDT = (n: number) => BigInt(Math.round(n * 1e6));

describe("cashOutBreakdown — mirrors ReservePool.redeem (20 bps by default, rounds down)", () => {
  it("200 → fee 0.40, net 199.60", () => {
    const b = cashOutBreakdown(USDT(200));
    expect(b.fee).toBe(USDT(0.4));
    expect(b.net).toBe(USDT(199.6));
    expect(b.fee + b.net).toBe(b.gross);
    expect(b.fiatNet).toBeNull();
  });

  it("rounds the fee down on dust", () => {
    const b = cashOutBreakdown(111n); // 111 * 20 / 10000 = 0.222 → 0
    expect(b.fee).toBe(0n);
    expect(b.net).toBe(111n);
  });

  it("prices the NET at the posted rate", () => {
    const b = cashOutBreakdown(USDT(100), "600000");
    expect(b.net).toBe(USDT(99.8));
    expect(b.fiatNet).toBe(59_880_000);
  });

  it("treats a negative gross as zero", () => {
    expect(cashOutBreakdown(-5n).gross).toBe(0n);
  });
});

describe("fiatEquivalent — no rate means no number, never 0", () => {
  it("multiplies at the rate", () => {
    expect(fiatEquivalent(USDT(12.5), "600000")).toBe(7_500_000);
  });
  it.each([undefined, null, "", "0", "-1", "abc"])("returns null for rate %p", (r) => {
    expect(fiatEquivalent(USDT(10), r as string | null | undefined)).toBeNull();
  });
  it("a zero balance with a rate is a real 0", () => {
    expect(fiatEquivalent(0n, "600000")).toBe(0);
  });
});

describe("formatLocaleNumber — the locale's own digits", () => {
  it("Persian digits for fa", () => {
    expect(formatLocaleNumber(1234567, "fa")).toBe("۱٬۲۳۴٬۵۶۷");
  });
  it("Western digits for en and tr", () => {
    expect(formatLocaleNumber(1234567, "en")).toBe("1,234,567");
    expect(formatLocaleNumber(1234567, "tr")).toBe("1.234.567");
  });
  it("no fractions", () => {
    expect(formatLocaleNumber(10.6, "en")).toBe("11");
  });
  it("falls back on an unknown locale tag", () => {
    expect(formatLocaleNumber(1000, "not a locale!")).toBe("1,000");
  });
});

describe("pickSarraf — override, then own sarraf, then none", () => {
  it("defaults to the member's own sarraf", () => {
    expect(pickSarraf(null, SARRAF_A)).toEqual({ sarraf: SARRAF_A, source: "own" });
  });
  it("a valid ?sarraf= override wins", () => {
    expect(pickSarraf(SARRAF_B, SARRAF_A)).toEqual({ sarraf: SARRAF_B, source: "override" });
  });
  it("ignores a malformed override", () => {
    expect(pickSarraf("0xnope", SARRAF_A)).toEqual({ sarraf: SARRAF_A, source: "own" });
  });
  it("none when the member has no sarraf yet", () => {
    expect(pickSarraf(null, undefined)).toEqual({ sarraf: "", source: "none" });
    expect(pickSarraf("", "0x0000000000000000000000000000000000000000")).toEqual({
      sarraf: "",
      source: "none",
    });
  });
});

describe("deskSuggestedFiat — cash-out priced on the net, cash-in on the gross", () => {
  const rates = { buyRate: "1000", sellRate: "1100" };
  it("off-ramp: buy rate × (amount − redeem fee), matching the customer's figure", () => {
    // 100 USDT gross → 0.2 fee → 99.8 net → 99,800 at 1000
    expect(deskSuggestedFiat("off-ramp", 100_000_000n, rates)).toBe(99_800);
    expect(deskSuggestedFiat("off-ramp", 100_000_000n, rates)).toBe(cashOutBreakdown(100_000_000n, "1000").fiatNet);
  });
  it("on-ramp: sell rate × gross (no fee on the way in)", () => {
    expect(deskSuggestedFiat("on-ramp", 100_000_000n, rates)).toBe(110_000);
  });
  it("no rate → no suggestion", () => {
    expect(deskSuggestedFiat("off-ramp", 100_000_000n, null)).toBeNull();
    expect(deskSuggestedFiat("off-ramp", 100_000_000n, { buyRate: null })).toBeNull();
  });
});
