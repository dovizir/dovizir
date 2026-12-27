import { describe, expect, it } from "vitest";
import { bpsPercent, depositQuote, issuanceFee, pendingRaise } from "./issuance-fee";

describe("the deposit charge mirrors ReservePool", () => {
  it("rounds up and is zero at a zero rate", () => {
    expect(issuanceFee(1n, 10n)).toBe(1n);
    expect(issuanceFee(1_000n, 10n)).toBe(1n);
    expect(issuanceFee(1_001n, 10n)).toBe(2n);
    expect(issuanceFee(5_000_000n, 0n)).toBe(0n);
    expect(issuanceFee(0n, 10n)).toBe(0n);
  });

  it("comes out of the USDT paid in", () => {
    expect(depositQuote(1_000_000_000n, 10n)).toEqual({ fee: 1_000_000n, minted: 999_000_000n });
    expect(depositQuote(1n, 10n)).toEqual({ fee: 1n, minted: 0n });
  });

  it("shows a raise only until it applies", () => {
    expect(pendingRaise(30n, 100, 99)).toEqual({ bps: 30n, at: 100 });
    expect(pendingRaise(30n, 100, 100)).toBeNull();
    expect(pendingRaise(0n, 0, 100)).toBeNull();
  });

  it("prints basis points as a percentage", () => {
    expect(bpsPercent(10n)).toBe("0.1");
    expect(bpsPercent(30)).toBe("0.3");
  });
});
