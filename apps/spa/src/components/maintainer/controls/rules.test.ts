import { describe, expect, it } from "vitest";
import {
  DAY, MAX_OPEN_CLAIMS, NO_LIMIT, ZERO_ADDRESS, charityArgs, coinInput, excess, factsOf, lastFour, limitValue,
  nextFilingAt, pauseState, recheck, sameAddress, swapNow, typedRight, usable, usdtInput,
} from "./rules";

const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("confirmation", () => {
  const shown = { ok: true, facts: factsOf("pause", 0), text: "until 5 pm" } as const;
  it("sends only when nothing the sentence depends on has changed", () => {
    expect(recheck(shown, { ...shown, text: "until 5:01 pm" })).toBe("send");
    expect(recheck(shown, { ok: true, facts: factsOf("pause", 9), text: "until 5 pm" })).toBe("changed");
    expect(recheck(shown, { ok: false, why: "unreadable" })).toBe("blocked");
    expect(recheck({ ok: false, why: "x" }, shown)).toBe("changed");
  });
  it("accepts the word as people type it, and nothing else", () => {
    expect(typedRight(" تأیید ", "تأیید")).toBe(true);
    expect(typedRight("تاييد", "تأیید")).toBe(true); // Arabic yeh, no hamza
    expect(typedRight("CONFIRM", "confirm")).toBe(true);
    expect(typedRight("", "confirm")).toBe(false);
    expect(typedRight("confir", "confirm")).toBe(false);
    expect(typedRight("", "")).toBe(false);
    expect(typedRight("79c8", lastFour(A))).toBe(true);
    expect(typedRight("93bc", lastFour(A))).toBe(false);
  });
});

describe("pause", () => {
  it("runs, then waits 7 days from its end", () => {
    expect(pauseState(0, 1_000)).toEqual({ paused: false, canPause: true, nextAt: 0 });
    expect(pauseState(2_000, 1_000)).toMatchObject({ paused: true, canPause: false });
    expect(pauseState(2_000, 2_000)).toMatchObject({ paused: false, canPause: false, nextAt: 2_000 + 7 * DAY });
    expect(pauseState(2_000, 2_000 + 7 * DAY).canPause).toBe(true);
  });
});

describe("swap provider", () => {
  it("keeps the current one until the announced date", () => {
    expect(swapNow({ current: A, pending: ZERO_ADDRESS, pendingAt: 0 }, 5)).toEqual({ inForce: A, next: null });
    expect(swapNow({ current: A, pending: B, pendingAt: 10 }, 9)).toEqual({ inForce: A, next: { address: B, at: 10 } });
    expect(swapNow({ current: A, pending: B, pendingAt: 10 }, 10)).toEqual({ inForce: B, next: null });
  });
});

describe("input", () => {
  it("never turns a mistake into a number", () => {
    expect(usdtInput("100.5")).toBe(100_500_000n);
    for (const s of ["", "1,000", "-1", "1e6", "0.0000001", "abc", "."]) expect(usdtInput(s)).toBeNull();
    expect(coinInput("0.5")).toBe(5n * 10n ** 17n);
  });
  it("knows a usable address", () => {
    expect(usable(A)).toBe(true);
    expect(usable(ZERO_ADDRESS)).toBe(false);
    expect(usable(A.slice(0, -1))).toBe(false);
    expect(usable(A.replace("C5", "c5"))).toBe(false); // a typo breaks the checksum
    expect(sameAddress(A, A.toLowerCase())).toBe(true);
    expect(sameAddress(undefined, undefined)).toBe(false);
  });
});

describe("limits", () => {
  it("refuses a general limit of zero: that would be a pause without an end", () => {
    expect(limitValue("amount", "0", false)).toBeNull();
    expect(limitValue("amount", "0", true)).toBeNull();
    expect(limitValue("default", "", false)).toBeNull();
    expect(limitValue("default", "", true)).toBe(0n);
    expect(limitValue("none", "", false)).toBe(NO_LIMIT);
    expect(limitValue("amount", "2000", false)).toBe(2_000_000_000n);
  });
});

describe("costs", () => {
  it("takes five in any seven days", () => {
    const filed = [0, 1, 2, 3, 4].map((d) => 1_000 + d * DAY);
    expect(nextFilingAt(filed.slice(1), 1_000 + 4 * DAY)).toBe(0);
    expect(nextFilingAt(filed, 1_000 + 4 * DAY)).toBe(1_000 + 7 * DAY);
    expect(nextFilingAt(filed, 1_000 + 7 * DAY)).toBe(0);
    expect(nextFilingAt([0, ...filed], 1_000 + 4 * DAY)).toBe(filed[filed.length - MAX_OPEN_CLAIMS] + 7 * DAY);
  });
  it("gives away only what is above the reserve and the debts", () => {
    expect(excess(150n, 100n, 20n)).toBe(30n);
    expect(excess(110n, 100n, 20n)).toBe(0n);
  });
});

describe("charities", () => {
  const row = (wallet: string, percent: string, name = "Help") => ({ wallet, percent, name });
  it("needs exactly 100%, names and real addresses", () => {
    expect(charityArgs([row(A, "33.33"), row(B, "66.67")], ZERO_ADDRESS)).toEqual([[A, B], [3333, 6667], ["Help", "Help"]]);
    expect(charityArgs([row(A, "99.99")], ZERO_ADDRESS)).toBeNull();
    expect(charityArgs([row(A, "100", " ")], ZERO_ADDRESS)).toBeNull();
    expect(charityArgs([row(A, "100")], A)).toBeNull(); // the treasury itself
    expect(charityArgs([row(A, "0"), row(B, "100")], ZERO_ADDRESS)).toBeNull();
    expect(charityArgs([], ZERO_ADDRESS)).toBeNull();
    expect(charityArgs(Array.from({ length: 21 }, () => row(A, "5")), ZERO_ADDRESS)).toBeNull();
  });
});
