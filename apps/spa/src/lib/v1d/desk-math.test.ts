import { describe, expect, it } from "vitest";
import {
  formatNative,
  formatUsdt,
  gasShortfall,
  hasCap,
  headroomAfterRedeem,
  parseAccountInput,
  parseUsdt,
  redeemQuote,
  selfPayMinimum,
  withdrawExcessQuote,
  groupUsdt,
} from "./desk-math";

const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe("redeemQuote — mirrors ReservePool.redeem", () => {
  it("charges 90 bps and pays the rest", () => {
    const q = redeemQuote(20_000_000n); // 20 USDT
    expect(q.fee).toBe(180_000n); // 0.18
    expect(q.net).toBe(19_820_000n);
    expect(q.fee + q.net).toBe(q.amount);
  });
  it("rounds the fee down", () => {
    expect(redeemQuote(111n).fee).toBe(0n); // 111*90/10000 = 0.999
    expect(redeemQuote(112n).fee).toBe(1n);
  });
  it("splits the fee 50/50, odd wei to overseeing", () => {
    const q = redeemQuote(1_234_567n); // fee 11111
    expect(q.fee).toBe(11_111n);
    expect(q.maintenance).toBe(5_555n);
    expect(q.overseeing).toBe(5_556n);
  });
  it("treats non-positive amounts as zero", () => {
    expect(redeemQuote(-5n)).toEqual({ amount: 0n, fee: 0n, net: 0n, maintenance: 0n, overseeing: 0n });
  });
});

describe("withdrawExcessQuote — mirrors ReservePool.withdrawExcess", () => {
  it("charges 90 bps on round amounts, like a redeem", () => {
    const q = withdrawExcessQuote(50_000_000_000n); // 50,000 USDT
    expect(q.fee).toBe(450_000_000n);
    expect(q.net).toBe(49_550_000_000n);
    expect(q.fee + q.net).toBe(q.amount);
  });
  it("rounds the fee UP, so dust always pays and it is never below a redeem", () => {
    expect(withdrawExcessQuote(1n).fee).toBe(1n);
    expect(withdrawExcessQuote(111n).fee).toBe(1n);
    expect(withdrawExcessQuote(10_000_000_001n).fee).toBe(90_000_001n);
    for (const a of [1n, 111n, 112n, 999_999n, 1_234_567n]) {
      expect(withdrawExcessQuote(a).fee).toBeGreaterThanOrEqual(redeemQuote(a).fee);
    }
  });
  it("treats non-positive amounts as zero", () => {
    expect(withdrawExcessQuote(0n).fee).toBe(0n);
  });
});

describe("parseUsdt / formatUsdt", () => {
  it("parses up to 6 decimals exactly", () => {
    expect(parseUsdt("20")).toBe(20_000_000n);
    expect(parseUsdt("0.1")).toBe(100_000n);
    expect(parseUsdt("1.000001")).toBe(1_000_001n);
    expect(parseUsdt("3.")).toBe(3_000_000n);
  });
  it("rejects malformed input", () => {
    for (const s of ["", "abc", "1.0000001", "-1", "1,5", "1e3"]) expect(parseUsdt(s)).toBe(0n);
  });
  it("formats without float error", () => {
    expect(formatUsdt(19_820_000n)).toBe("19.82");
    expect(formatUsdt(1_000_001n)).toBe("1.000001");
    expect(formatUsdt(0n)).toBe("0");
  });
});

describe("parseAccountInput — handle or address", () => {
  it("accepts a raw address", () => {
    expect(parseAccountInput(` ${A} `)).toEqual({ kind: "address", address: A });
  });
  it("accepts @handle and bare handle, lower-cased", () => {
    expect(parseAccountInput("@Alice")).toEqual({ kind: "handle", handle: "alice" });
    expect(parseAccountInput("bob-shop")).toEqual({ kind: "handle", handle: "bob-shop" });
  });
  it("reads a pay link's `to`", () => {
    expect(parseAccountInput("https://qa.dovizir.com/pay?to=%40alice&amount=5")).toEqual({ kind: "handle", handle: "alice" });
    expect(parseAccountInput(`/pay?to=${A}`)).toEqual({ kind: "address", address: A });
  });
  it("reads a JSON QR payload", () => {
    expect(parseAccountInput(JSON.stringify({ account: A }))).toEqual({ kind: "address", address: A });
  });
  it("rejects invalid handles and junk", () => {
    expect(parseAccountInput("@a")).toEqual({ kind: "invalid" });
    expect(parseAccountInput("@-bad")).toEqual({ kind: "invalid" });
    expect(parseAccountInput("not a handle!")).toEqual({ kind: "invalid" });
    expect(parseAccountInput("0x1234")).toEqual({ kind: "invalid" });
    expect(parseAccountInput("   ")).toEqual({ kind: "empty" });
  });
});

describe("headroomAfterRedeem", () => {
  it("gives back exactly the redeemed amount", () => {
    expect(headroomAfterRedeem(2_000n, 1_500n, 200n)).toBe(700n);
  });
  it("clamps at zero both ways", () => {
    expect(headroomAfterRedeem(1_000n, 1_500n, 100n)).toBe(0n);
    expect(headroomAfterRedeem(1_000n, 50n, 100n)).toBe(1_000n);
  });
});

describe("desk gas minimum before certification (unsponsored deposit)", () => {
  const CELO = 10n ** 18n;
  it("Celo mainnet needs 1.5 CELO, Celo Sepolia less, unknown chains no figure", () => {
    expect(selfPayMinimum(42220)).toBe((15n * CELO) / 10n);
    expect(selfPayMinimum(11142220)! < selfPayMinimum(42220)!).toBe(true);
    expect(selfPayMinimum(8453)).toBeUndefined();
  });
  it("flags a balance below the minimum, not one at or above it", () => {
    expect(gasShortfall(CELO / 2n, 42220)).toEqual({ short: true, min: (15n * CELO) / 10n });
    expect(gasShortfall((15n * CELO) / 10n, 42220).short).toBe(false);
    expect(gasShortfall(2n * CELO, 42220).short).toBe(false);
    expect(gasShortfall(CELO / 2n, 11142220).short).toBe(false); // enough on Sepolia
  });
  it("never warns without a balance or a known chain", () => {
    expect(gasShortfall(undefined, 42220).short).toBe(false);
    expect(gasShortfall(0n, 8453)).toEqual({ short: false, min: undefined });
  });
  it("formats wei for the message", () => {
    expect(formatNative((15n * CELO) / 10n)).toBe("1.5");
    expect(formatNative(0n)).toBe("0");
    expect(formatNative(123_456_789_000_000_000n)).toBe("0.1234");
    expect(formatNative(2n * CELO)).toBe("2");
  });
});

describe("entryThreshold (audit A1, #78)", () => {
  it("is the floor, but never below MIN_ENTRY_TWAB", async () => {
    const { entryThreshold } = await import("./desk-math");
    expect(entryThreshold(0n, 1_000_000_000n)).toBe(1_000_000_000n);
    expect(entryThreshold(4n, 1_000_000_000n)).toBe(1_000_000_000n);
    expect(entryThreshold(5_000_000_000n, 1_000_000_000n)).toBe(5_000_000_000n);
    expect(entryThreshold(7n, 0n)).toBe(7n); // a registry without the constant
  });
});

describe("hasCap", () => {
  it("treats type(uint256).max as no limit, anything else as a cap", () => {
    expect(hasCap(2n ** 256n - 1n)).toBe(false);
    expect(hasCap(100_000_000_000n)).toBe(true);
    expect(hasCap(0n)).toBe(true);
  });
});

describe("groupUsdt", () => {
  it("adds thousands separators without losing digits", () => {
    expect(groupUsdt(10_000_000_000_000n)).toBe("10,000,000");
    expect(groupUsdt(1_234_000_001n)).toBe("1,234.000001");
    expect(groupUsdt(999_000_000n)).toBe("999");
    expect(groupUsdt(1n)).toBe("0.000001");
  });
});
