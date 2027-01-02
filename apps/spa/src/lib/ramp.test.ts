import { describe, it, expect } from "vitest";
import { formatIou, parseIou } from "@dovizir/sdk";
import { cashOutBreakdown, deskSuggestedFiat, deskSuggestedHawala, fiatEquivalent, formatLocaleNumber, hawalaForFiat, pickSarraf } from "./ramp";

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

/** What the net of `gross` is worth at `rate`, as an exact comparison with `fiat`. */
const covers = (gross: bigint, fiat: bigint, rate: [bigint, bigint], bps: bigint) =>
  cashOutBreakdown(gross, null, bps).net * rate[0] >= fiat * 1_000_000n * rate[1];

describe("hawalaForFiat — the hawala a local amount takes, fee included", () => {
  it("35,000 lira at 41 lira: 855.37 USDT, fee 1.71, and the rest is worth at least 35,000", () => {
    const gross = hawalaForFiat("35000", "41", 20n)!;
    expect(gross).toBe(855_370_000n);
    expect(cashOutBreakdown(gross - 10_000n, "41", 20n).net * 41n).toBeLessThan(35_000_000_000n); // a cent less is not enough
  });

  it("toman travels as rial: 50,000,000 toman at 102,000 toman", () => {
    expect(hawalaForFiat("500000000", "1020000", 20n)).toBe(491_180_000n); // 490.196… net, 491.178… gross
  });

  it("always enough, never a cent too much", () => {
    const rates: [string, [bigint, bigint]][] = [["1", [1n, 1n]], ["41", [41n, 1n]], ["41.85", [4185n, 100n]], ["1020000", [1_020_000n, 1n]], ["0.75", [75n, 100n]]];
    for (const [text, rate] of rates)
      for (const bps of [0n, 20n, 33n, 50n])
        for (const fiat of [1n, 7n, 41n, 999n, 35_000n, 123_456_789n, 9_007_199_254_740_993n]) {
          const gross = hawalaForFiat(String(fiat), text, bps)!;
          const label = `${fiat} at ${text}, ${bps} bps`;
          expect(gross % 10_000n, label).toBe(0n);
          expect(covers(gross, fiat, rate, bps), label).toBe(true);
          // Two cents less is always short (the fee's own rounding can hide one unit, never a cent).
          if (gross > 20_000n) expect(covers(gross - 20_000n, fiat, rate, bps), label).toBe(false);
        }
  });

  it("the figure shown is the whole figure (no hidden digits cut off)", () => {
    const gross = hawalaForFiat("35000", "41.85", 20n)!;
    expect(parseIou(formatIou(gross))).toBe(gross);
  });

  it("no rate or no amount → no number", () => {
    for (const r of [undefined, null, "", "0", "0.0", "-1", "abc", "1e3"]) expect(hawalaForFiat("35000", r, 20n)).toBeNull();
    for (const f of [undefined, null, "", "0", "-5", "1.5", "abc"]) expect(hawalaForFiat(f, "41", 20n)).toBeNull();
    expect(hawalaForFiat("35000", "41", 10_000n)).toBeNull();
  });
});

describe("deskSuggestedHawala — the desk sees what the customer saw", () => {
  const rates = { buyRate: "41", sellRate: "43" };
  it("cash-out: the same figure as the customer's screen", () => {
    expect(deskSuggestedHawala("off-ramp", "35000", rates, 20n)).toBe(hawalaForFiat("35000", "41", 20n));
  });
  it("cash-in: the sell rate, rounded down, no fee", () => {
    expect(deskSuggestedHawala("on-ramp", "35000", rates, 20n)).toBe(813_950_000n); // 813.953…
  });
  it("no rate → no suggestion", () => {
    expect(deskSuggestedHawala("off-ramp", "35000", null, 20n)).toBeNull();
    expect(deskSuggestedHawala("on-ramp", "35000", null, 20n)).toBeNull();
  });
});
