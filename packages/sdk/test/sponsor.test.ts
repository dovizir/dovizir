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

  it("lowers the fee so the prefund fits maxCostPerOp (Celo: CELO-denominated caps)", () => {
    const celo = { ...C, maxFeePerGas: 1_000_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, maxCostPerOp: 3n * 10n ** 18n };
    const f = sponsoredGasFields({ preVerificationGas: 100_000n, verificationGasLimit: 1_200_000n, callGasLimit: 300_000n },
      { maxFeePerGas: 1_000_000_000_000n, maxPriorityFeePerGas: 1_000_000n }, PM, celo);
    const gas = f.callGasLimit + 3n * f.verificationGasLimit + f.preVerificationGas;
    expect(gas * f.maxFeePerGas).toBeLessThanOrEqual(celo.maxCostPerOp);
    expect(f.maxFeePerGas).toBeLessThan(celo.maxFeePerGas);
  });

  it("leaves the fee alone when the prefund already fits", () => {
    const f = sponsoredGasFields(est, fees, PM, { ...C, maxCostPerOp: 10n ** 18n });
    expect(f.maxFeePerGas).toBe(fees.maxFeePerGas);
  });
});

// The recovery VETO as the app sends it. DovizirPaymaster refuses a veto whose
// callGasLimit exceeds CANCEL_CALL_GAS (150k; it was 100k, which refused the
// app's own padded veto). The estimate is Alto 0.0.21's, measured for the veto
// on a Celo fork with a passkey owner (PR #84). Mirrors
// packages/contracts/test/VetoAppShape.t.sol: change one, change both.
describe("recovery veto sponsorship (Celo caps)", () => {
  const CANCEL_CALL_GAS = 150_000n; // DovizirPaymaster.sol
  const celo = {
    maxPreVerificationGas: 400_000n,
    maxVerificationGasLimit: 1_500_000n,
    maxCallGasLimit: 1_000_000n,
    maxFeePerGas: 1_000n * 10n ** 9n,
    maxPriorityFeePerGas: 10n ** 9n,
    maxCostPerOp: 3n * 10n ** 18n,
  };
  const vetoEstimate = { preVerificationGas: 70_485n, verificationGasLimit: 123_834n, callGasLimit: 95_231n };
  // connector.ts fees(): 2 x base fee (200 gwei on Celo) + a 0.001 gwei tip
  const celoFees = { maxFeePerGas: 400n * 10n ** 9n + 1_000_000n, maxPriorityFeePerGas: 1_000_000n };

  it("pads the measured veto to the gas the paymaster test assumes, within the veto cap", () => {
    const f = sponsoredGasFields(vetoEstimate, celoFees, PM, celo);
    expect(f.preVerificationGas).toBe(81_057n);
    expect(f.verificationGasLimit).toBe(232_409n);
    expect(f.callGasLimit).toBe(109_515n);
    expect(f.callGasLimit > 100_000n).toBe(true); // what the old cap refused
    expect(f.callGasLimit <= CANCEL_CALL_GAS).toBe(true);
    const gas = f.callGasLimit + 3n * f.verificationGasLimit + f.preVerificationGas;
    expect(gas * f.maxFeePerGas <= celo.maxCostPerOp).toBe(true);
  });
});
