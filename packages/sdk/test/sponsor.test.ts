// Run: npx vitest run packages/sdk/test/sponsor.test.ts   (from repo root)
import { describe, expect, it } from "vitest";
import { OP_LIFETIME_S, OP_NONCE_KEY, sendSelfPaidUserOperation, sendSponsoredUserOperation, sponsoredGasFields, sponsoredPaymasterAndData, type SignedOperation, DEFAULT_PAYMASTER_CAPS as C, PAYMASTER_VALIDATION_OVERHEAD, SponsorshipError } from "../src/sponsor";

const PM = "0x610178dA211FEF7D417bC0e6FeD39F05609AD788" as const;
const est = { preVerificationGas: 60_000n, verificationGasLimit: 400_000n, callGasLimit: 120_000n };
const fees = { maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n };

describe("sponsored gas fields", () => {
  it("pads the unsponsored estimate and adds the paymaster's validation overhead", () => {
    const f = sponsoredGasFields(est, fees, PM, undefined, 0x6b49d200n);
    expect(f.preVerificationGas).toBe(69_000n);
    expect(f.verificationGasLimit).toBe(460_000n + PAYMASTER_VALIDATION_OVERHEAD);
    expect(f.callGasLimit).toBe(138_000n);
    expect(f.paymasterAndData).toBe(PM + "00006b49d200"); // the paymaster, then the end time
  });

  it("without an end time from the caller still gives one", () => {
    const end = BigInt("0x" + sponsoredGasFields(est, fees, PM).paymasterAndData.slice(42));
    expect(Number(end)).toBeGreaterThan(Date.now() / 1000 + Number(OP_LIFETIME_S) - 5);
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

  it("near the cap the paymaster's allowance shrinks to what a payment needs, and no further", () => {
    const at = (verificationGasLimit: bigint) => sponsoredGasFields({ ...est, verificationGasLimit }, fees, PM).verificationGasLimit;
    expect(at(1_000_000n)).toBe(1_150_000n + 130_000n);
    expect(at(1_200_000n)).toBe(C.maxVerificationGasLimit); // 1,380,000 + 120,000
    expect(() => at(1_230_000n)).toThrow(/verificationGasLimit/); // 1,414,500 + 90,000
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
    expect(f.verificationGasLimit).toBe(272_409n);
    expect(f.callGasLimit).toBe(109_515n);
    expect(f.callGasLimit > 100_000n).toBe(true); // what the old cap refused
    expect(f.callGasLimit <= CANCEL_CALL_GAS).toBe(true);
    const gas = f.callGasLimit + 3n * f.verificationGasLimit + f.preVerificationGas;
    expect(gas * f.maxFeePerGas <= celo.maxCostPerOp).toBe(true);
  });
});

describe("sending", () => {
  const SENDER = "0x1111111111111111111111111111111111111111" as const;
  const EP = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789" as const;
  const NOW = 1_900_000_000n; // the chain's clock, far from this machine's

  function setup(answer: () => Promise<string>) {
    const sent: any[] = [];
    const keys: unknown[] = [];
    const options: unknown[] = [];
    const account = {
      address: SENDER,
      entryPoint: { address: EP, version: "0.6" },
      getNonce: async (p?: { key?: bigint }) => { keys.push(p?.key); return 7n; },
      signUserOperation: async () => "0x1234",
    };
    const bundler = {
      client: { chain: { id: 42220 }, getBlock: async () => ({ timestamp: NOW }) },
      prepareUserOperation: async (p: any) => ({ sender: SENDER, nonce: p.nonce, initCode: "0x", callData: "0x", signature: "0x" }),
      estimateUserOperationGas: async () => est,
      request: async (r: any, o: unknown) => { sent.push(r.params[0]); options.push(o); return answer(); },
    };
    const go = (onSigned?: (op: SignedOperation) => void) =>
      sendSponsoredUserOperation({ bundler, account, calls: [], paymaster: PM, fees: async () => fees, onSigned });
    return { sent, keys, options, bundler, account, go };
  }

  it("ends the operation five minutes ahead by the chain's clock, on the one nonce key", async () => {
    const { sent, keys, go } = setup(async () => "0xhash");
    expect(await go()).toBe("0xhash");
    expect(sent[0].paymasterAndData).toBe(sponsoredPaymasterAndData(PM, NOW + OP_LIFETIME_S));
    expect(keys).toEqual([OP_NONCE_KEY]);
    expect(sent[0].nonce).toBe("0x7");
  });

  it("names the operation before it is sent, so a lost answer can be followed up", async () => {
    const { go } = setup(async () => { throw new Error("connection lost"); });
    let op: SignedOperation | undefined;
    await expect(go((o) => { op = o; })).rejects.toThrow("connection lost");
    expect(op).toMatchObject({ nonce: 7n, validUntil: NOW + OP_LIFETIME_S });
    expect(op!.hash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("hands it over once: a repetition's answer would hide that the first was taken", async () => {
    const { options, go } = setup(async () => "0xhash");
    await go();
    expect(options).toEqual([{ retryCount: 0 }]);
  });

  it("self-paid: the same nonce key, no paymaster, no end time, named before it is sent, and sent once", async () => {
    const { sent, keys, options, bundler, account } = setup(async () => "0xhash");
    let op: SignedOperation | undefined;
    bundler.prepareUserOperation = async (p: any) => ({ sender: SENDER, nonce: p.nonce, initCode: "0x", callData: "0x", signature: "0x", paymasterAndData: "0x", ...est, maxFeePerGas: p.maxFeePerGas, maxPriorityFeePerGas: p.maxPriorityFeePerGas });
    expect(await sendSelfPaidUserOperation({ bundler, account, calls: [], fees, onSigned: (o) => { expect(sent).toEqual([]); op = o; } })).toBe("0xhash");
    expect(op).toMatchObject({ nonce: 7n, validUntil: undefined, ...fees });
    expect(sent[0]).toMatchObject({ paymasterAndData: "0x", signature: "0x1234" });
    expect(keys).toEqual([OP_NONCE_KEY]);
    expect(options).toEqual([{ retryCount: 0 }]);
  });
});
