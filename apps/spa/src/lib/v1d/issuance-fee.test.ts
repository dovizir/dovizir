import { describe, expect, it } from "vitest";
import {
  EARLY_VOLUME,
  FEE_ACTIVATION_VOLUME,
  activationPercent,
  bpsPercent,
  exemption,
  issuanceFee,
  depositQuote,
  payingBps,
  type FeeState,
} from "./issuance-fee";

const DEPLOYED = 1_800_000_000;
const DAY = 86_400;
const base: FeeState = {
  totalIssued: 0n,
  activatedAt: 0,
  deployedAt: DEPLOYED,
  rateBps: 10n,
  issuedBeforeFee: 0n,
  firstCertifiedAt: DEPLOYED + DAY,
};
const active = { ...base, totalIssued: FEE_ACTIVATION_VOLUME + 1n, activatedAt: DEPLOYED + 300 * DAY };

describe("issuance fee mirrors ReservePool", () => {
  it("rounds up and is never non-zero at rate 0", () => {
    expect(issuanceFee(1n, 10n)).toBe(1n);
    expect(issuanceFee(1_000n, 10n)).toBe(1n);
    expect(issuanceFee(1_001n, 10n)).toBe(2n);
    expect(issuanceFee(5_000_000n, 0n)).toBe(0n);
    expect(issuanceFee(0n, 10n)).toBe(0n);
  });

  it("charges nothing before activation", () => {
    expect(payingBps(base, DEPLOYED + DAY)).toBe(0n);
    expect(payingBps(active, active.activatedAt)).toBe(10n);
  });

  it("takes the fee out of the deposit", () => {
    expect(depositQuote(1_000_000_000n, 10n)).toEqual({ fee: 1_000_000n, minted: 999_000_000n });
    expect(depositQuote(1_000_000_000n, 0n)).toEqual({ fee: 0n, minted: 1_000_000_000n });
    expect(depositQuote(1n, 10n)).toEqual({ fee: 1n, minted: 0n }); // the contract refuses this
  });

  it("exempts an early adopter for exactly 182 days", () => {
    const s = { ...active, issuedBeforeFee: EARLY_VOLUME + 1n };
    const until = s.activatedAt + 182 * DAY;
    expect(exemption(s, until - 1)).toEqual({ kind: "exempt", until });
    expect(payingBps(s, until - 1)).toBe(0n);
    expect(exemption(s, until)).toEqual({ kind: "ended", at: until });
    expect(payingBps(s, until)).toBe(10n);
  });

  it("needs MORE than $100k and certification in the window", () => {
    expect(exemption({ ...active, issuedBeforeFee: EARLY_VOLUME }, active.activatedAt).kind).toBe("none");
    const late = { ...base, firstCertifiedAt: DEPLOYED + 182 * DAY + 1, issuedBeforeFee: EARLY_VOLUME + 1n };
    expect(exemption(late, DEPLOYED + 200 * DAY).kind).toBe("none");
    expect(exemption({ ...base, issuedBeforeFee: EARLY_VOLUME + 1n }, DEPLOYED + DAY).kind).toBe("qualified");
    expect(exemption(base, DEPLOYED + 200 * DAY)).toMatchObject({ kind: "earning", certified: true });
    expect(exemption({ ...base, firstCertifiedAt: 0 }, DEPLOYED + DAY)).toMatchObject({ kind: "earning", certified: false });
    expect(exemption({ ...base, firstCertifiedAt: 0 }, DEPLOYED + 183 * DAY).kind).toBe("none");
  });

  it("formats progress and rate", () => {
    expect(activationPercent(0n)).toBe(0);
    expect(activationPercent(FEE_ACTIVATION_VOLUME / 3n)).toBe(33.3);
    expect(activationPercent(FEE_ACTIVATION_VOLUME * 2n)).toBe(100);
    expect(bpsPercent(10n)).toBe("0.1");
    expect(bpsPercent(0n)).toBe("0");
  });
});
