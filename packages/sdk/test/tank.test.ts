// Run: npx vitest run packages/sdk/test/tank.test.ts   (from repo root)
import { describe, expect, it } from "vitest";
import { decodeAbiParameters } from "viem";
import { paymentsLeft, tankLevel, minimumOut, surelySold, PAYMENT_GAS, PAYMENT_RESERVE_GAS } from "../src/tank";
import { fuelGasFields, fuelPaymasterAndData, fuelAuthorization, SponsorshipError, DEFAULT_PAYMASTER_CAPS } from "../src/sponsor";

const GWEI = 1_000_000_000n;
const PM = "0x610178dA211FEF7D417bC0e6FeD39F05609AD788" as const;

describe("tank as payments", () => {
  const base = 200n * GWEI; // Celo
  it("is empty below what one payment reserves", () => {
    const reserve = PAYMENT_RESERVE_GAS * (2n * base + 1_000_000n);
    expect(paymentsLeft(reserve - 1n, base)).toBe(0);
    expect(paymentsLeft(reserve, base)).toBe(1);
    expect(paymentsLeft(reserve + 10n * PAYMENT_GAS * (base + 1_000_000n), base)).toBe(11);
    expect(tankLevel(0)).toBe("empty");
    expect(tankLevel(49)).toBe("low");
    expect(tankLevel(50)).toBe("ok");
  });

  it("asks a swap for at least 98% of the spot quote", () => {
    expect(minimumOut(1_000n)).toBe(980n);
  });

  it("sets the take-back minimum on all but the op's own reservation", () => {
    const e = 10n ** 18n;
    // 100 CELO, 3 CELO cap: the sale may lose 2% of 97, not half of 100
    expect(surelySold(100n * e, 3n * e)).toBe(97n * e);
    expect(surelySold(6n * e, 3n * e)).toBe(3n * e);
    expect(surelySold(1n * e, 3n * e)).toBe(e / 2n);
  });
});

describe("USDT top-up op", () => {
  const celo = {
    ...DEFAULT_PAYMASTER_CAPS,
    maxFeePerGas: 1000n * GWEI,
    maxPriorityFeePerGas: GWEI,
    maxCostPerOp: 3n * 10n ** 18n,
    maxVerificationGasLimit: 900_000n,
    maxCallGasLimit: 400_000n,
    maxPreVerificationGas: 120_000n,
  };
  const fees = { maxFeePerGas: 400n * GWEI, maxPriorityFeePerGas: 1_000_000n };
  const nonce = `0x${"11".repeat(32)}` as const;

  it("encodes Fuel after the paymaster address", () => {
    const fuel = { usdtAmount: 5_000_000n, minCeloOut: 10n ** 19n, validBefore: 123n, nonce, signature: "0x1234" as const };
    const data = fuelPaymasterAndData(PM, fuel);
    expect(data.startsWith(PM)).toBe(true);
    const [got] = decodeAbiParameters(
      [{ type: "tuple", components: [
        { name: "usdtAmount", type: "uint256" }, { name: "minCeloOut", type: "uint256" },
        { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "signature", type: "bytes" },
      ] }],
      `0x${data.slice(42)}`,
    );
    expect(got).toEqual(fuel);
  });

  it("authorizes the paymaster only, from the token's own domain", () => {
    const t = fuelAuthorization({ token: PM, tokenName: "Tether USD", chainId: 42220, from: PM, paymaster: PM, value: 1n, validBefore: 2n, nonce });
    expect(t.primaryType).toBe("ReceiveWithAuthorization");
    expect(t.domain).toMatchObject({ name: "Tether USD", version: "1", chainId: 42220 });
  });

  it("leaves room to deploy the account, check the token and swap", () => {
    const est = { preVerificationGas: 60_000n, verificationGasLimit: 520_000n, callGasLimit: 30_000n };
    const f = fuelGasFields(est, fees, PM, celo, 900);
    expect(f.verificationGasLimit).toBe(848_000n);
    expect(f.preVerificationGas).toBe(69_000n + 16n * 900n);
    expect(f.maxCost).toBe((f.callGasLimit + 3n * f.verificationGasLimit + f.preVerificationGas) * f.maxFeePerGas);
    expect(fuelGasFields({ ...est, verificationGasLimit: 100_000n }, fees, PM, celo, 900).verificationGasLimit).toBe(600_000n);
    expect(() => fuelGasFields({ ...est, verificationGasLimit: 700_000n }, fees, PM, celo, 900)).toThrow(SponsorshipError);
  });
});
