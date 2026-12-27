import { describe, expect, it } from "vitest";
import {
  formatNative,
  formatUsdt,
  hasCap,
  headroomAfterRedeem,
  parseAccountInput,
  parseUsdt,
  redeemQuote,
  redeemLockedUntil,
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

describe("redeemLockedUntil — mirrors ReservePool.REDEEM_LOCK", () => {
  it("locks for 24h after the last deposit", () => {
    expect(redeemLockedUntil(1_000, 1_000)).toBe(87_400);
    expect(redeemLockedUntil(1_000, 87_399)).toBe(87_400);
    expect(redeemLockedUntil(1_000, 87_400)).toBe(0);
    expect(redeemLockedUntil(0, 10)).toBe(0); // never deposited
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

describe("pendingFloorRise", () => {
  const DAY = 86400;
  it("reaches newcomers after 30 days and certified desks after 60", async () => {
    const { pendingFloorRise } = await import("./desk-math");
    expect(pendingFloorRise(0n, 0, true, 0)).toBeUndefined();
    expect(pendingFloorRise(9n, 0, false, 30 * DAY - 1)).toEqual({ floor: 9n, at: 30 * DAY });
    expect(pendingFloorRise(9n, 0, false, 30 * DAY)).toBeUndefined();
    expect(pendingFloorRise(9n, 0, true, 30 * DAY)).toEqual({ floor: 9n, at: 60 * DAY });
    expect(pendingFloorRise(9n, 0, true, 60 * DAY)).toBeUndefined();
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
