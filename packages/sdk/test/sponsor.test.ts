// Run: npx vitest run packages/sdk/test/sponsor.test.ts   (from repo root)
import { describe, expect, it } from "vitest";
import { sponsoredGasFields, DEFAULT_PAYMASTER_CAPS as C, PAYMASTER_VALIDATION_OVERHEAD, SponsorshipError } from "../src/sponsor";

const PM = "0x610178dA211FEF7D417bC0e6FeD39F05609AD788" as const;
const est = { preVerificationGas: 60_000n, verificationGasLimit: 400_000n, callGasLimit: 120_000n };
const fees = { maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n };

describe("sponsored gas fields", () => {
  it("pads the unsponsored estimate and adds the paymaster's validation overhead", () => {
    const f = sponsoredGasFields(est, fees, PM);
    expect(f.preVerificationGas).toBe(69_000n);
    expect(f.verificationGasLimit).toBe(460_000n + PAYMASTER_VALIDATION_OVERHEAD);
    expect(f.callGasLimit).toBe(138_000n);
    expect(f.paymasterAndData).toBe(PM);
  });

  it("clamps fees to the paymaster's caps (a fee spike can't make ops unsponsorable)", () => {
    const f = sponsoredGasFields(est, { maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n }, PM);
    expect(f.maxFeePerGas).toBe(C.maxFeePerGas);
    expect(f.maxPriorityFeePerGas).toBe(C.maxPriorityFeePerGas);
  });

  it("refuses an op that cannot fit, rather than under-provisioning it", () => {
    expect(() => sponsoredGasFields({ ...est, callGasLimit: 900_000n }, fees, PM)).toThrow(SponsorshipError);
    expect(() => sponsoredGasFields({ ...est, verificationGasLimit: 1_300_000n }, fees, PM)).toThrow(/verificationGasLimit/);
  });

  it("everything it returns is within every cap", () => {
    const f = sponsoredGasFields(est, fees, PM);
    expect(f.preVerificationGas <= C.maxPreVerificationGas).toBe(true);
    expect(f.verificationGasLimit <= C.maxVerificationGasLimit).toBe(true);
    expect(f.callGasLimit <= C.maxCallGasLimit).toBe(true);
  });
});
