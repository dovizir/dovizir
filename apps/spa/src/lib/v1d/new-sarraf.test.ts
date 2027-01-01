import { describe, expect, it } from "vitest";
import { coins, consentUsable, gasNeeded, newSarrafNeeds, recheckDue, type NewSarrafInput } from "./new-sarraf";

const E = 10n ** 18n;
const ready: NewSarrafInput = { live: false, suspended: false, backing: 1_000_000n, minBacking: 1_000_000n, tank: 101n * E, gas: 100n * E, perOp: E };

describe("what a new sarraf needs to add a customer", () => {
  it("some USDT, and gas beyond what the call itself sets aside", () => {
    expect(newSarrafNeeds(ready)).toEqual([]);
    expect(newSarrafNeeds({ ...ready, backing: 999_999n })).toEqual(["usdt"]);
    expect(newSarrafNeeds({ ...ready, tank: gasNeeded(ready) - 1n })).toEqual(["gas"]);
    expect(newSarrafNeeds({ ...ready, backing: 0n, tank: 0n })).toEqual(["usdt", "gas"]);
  });
  it("nothing once it is certified", () => {
    expect(newSarrafNeeds({ ...ready, live: true, backing: 0n, tank: 0n })).toEqual([]);
  });
  it("a consent runs out", () => {
    expect(consentUsable(undefined, 1)).toBe(false);
    expect(consentUsable({ deadline: 10 }, 10)).toBe(false);
    expect(consentUsable({ deadline: 11 }, 10)).toBe(true);
  });
  it("amounts: what is needed rounds up, what is there rounds down", () => {
    expect(coins(100n * E + 1n, true)).toBe("100.1");
    expect(coins(100n * E - 1n, false)).toBe("99.9");
    expect(coins(100n * E, true)).toBe("100");
  });
  it("a business is due for another check after a year", () => {
    expect(recheckDue(0, 10 ** 9)).toBe(false);
    expect(recheckDue(1000, 1000 + 365 * 86400 - 1)).toBe(false);
    expect(recheckDue(1000, 1000 + 365 * 86400)).toBe(true);
  });
});
