import { beforeEach, describe, expect, it } from "vitest";
import { autoRecovererDecision, clearRecoveryOptedOut, isRecoveryOptedOut, markRecoveryOptedOut } from "./recovery-opt";

const S = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const ZERO = "0x0000000000000000000000000000000000000000";

describe("autoRecovererDecision", () => {
  it("opts a new member in to the sarraf of its invite link", () => {
    expect(autoRecovererDecision({ chosen: S, sponsor: S, current: ZERO, optedOut: false })).toBe("set");
  });
  it("is done once the chain has it (any case)", () => {
    expect(autoRecovererDecision({ chosen: S.replace("aa", "AA"), sponsor: S, current: S, optedOut: false })).toBe("done");
  });
  it("never auto-chooses a sarraf the member did not join through (F4)", () => {
    expect(autoRecovererDecision({ chosen: null, sponsor: S, current: ZERO, optedOut: false })).toBe("skip");
    expect(autoRecovererDecision({ chosen: S, sponsor: OTHER, current: ZERO, optedOut: false })).toBe("skip");
  });
  it("regression: an opt-out sticks; the next write must not silently re-arm recovery", () => {
    expect(autoRecovererDecision({ chosen: S, sponsor: S, current: ZERO, optedOut: true })).toBe("skip");
  });
});

describe("opt-out flag", () => {
  const mem = new Map<string, string>();
  beforeEach(() => {
    mem.clear();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => void mem.set(k, v),
        removeItem: (k: string) => void mem.delete(k),
      },
    };
  });
  it("is per account and case-insensitive", () => {
    const A = "0xAbC0000000000000000000000000000000000001";
    markRecoveryOptedOut(A);
    expect(isRecoveryOptedOut(A.toLowerCase())).toBe(true);
    expect(isRecoveryOptedOut(OTHER)).toBe(false);
    clearRecoveryOptedOut(A.toLowerCase());
    expect(isRecoveryOptedOut(A)).toBe(false);
  });
});
