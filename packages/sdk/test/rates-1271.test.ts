// Run: npx vitest run packages/sdk/test/rates-1271.test.ts   (from repo root)
// v1 sarrafs operate passkey smart accounts: their rate/quote signatures are
// ERC-1271 (or ERC-6492 before deployment), not 65-byte ECDSA. Verification
// must go through the chain when a client is available.
import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildIndicativeRateTypedData,
  verifyIndicativeRate,
  verifyFirmQuote,
  buildFirmQuoteTypedData,
  type IndicativeRate,
  type FirmQuote,
} from "../src/rates";

const eoa = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const G = "0x3333333333333333333333333333333333333333" as const;
const SMART = "0x6Cb45067B53d5f7709c99d8638CaE6178b7A59e9" as const;

const rate = (sarraf: `0x${string}`): IndicativeRate =>
  ({ sarraf, fiat: "IRR", buyRate: "1000000", sellRate: "1020000", minUsdt: "1", maxUsdt: "2000",
     effectiveFrom: 1_800_000_000n, nonce: 1n }) as unknown as IndicativeRate;

/** Minimal stand-in for a viem PublicClient: records what it was asked. */
function fakeClient(answer: boolean) {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    verifyTypedData: async (args: Record<string, unknown>) => {
      calls.push(args);
      return answer;
    },
  };
}

describe("rate signatures from smart-account sarrafs", () => {
  it("with a client, verification asks the chain about rate.sarraf (ERC-1271/6492)", async () => {
    const c = fakeClient(true);
    const sig = ("0x" + "ab".repeat(400)) as `0x${string}`; // long 1271/6492 blob
    expect(await verifyIndicativeRate(rate(SMART), sig, 31337, G, c)).toBe(true);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]!.address).toBe(SMART);
    expect(c.calls[0]!.signature).toBe(sig);
    expect(c.calls[0]!.primaryType).toBe("IndicativeRate");
    expect(c.calls[0]!.domain).toMatchObject({ chainId: 31337, verifyingContract: G });
  });

  it("a chain 'no' is a no", async () => {
    expect(await verifyIndicativeRate(rate(SMART), "0x1234", 31337, G, fakeClient(false))).toBe(false);
  });

  it("a throwing client (RPC down) fails closed", async () => {
    const c = { verifyTypedData: async () => { throw new Error("rpc down"); } };
    expect(await verifyIndicativeRate(rate(SMART), "0x1234", 31337, G, c)).toBe(false);
  });

  it("the zero address signs nothing, even when the chain says yes", async () => {
    const zero = `0x${"00".repeat(20)}` as const;
    expect(await verifyIndicativeRate(rate(zero), "0x1234", 31337, G, fakeClient(true))).toBe(false);
    expect(await verifyFirmQuote({ sarraf: zero } as unknown as FirmQuote, "0x1234", 31337, G, fakeClient(true))).toBe(false);
  });

  it("without a client, plain ECDSA still verifies (back-compat)", async () => {
    const r = rate(eoa.address);
    const sig = await eoa.signTypedData(buildIndicativeRateTypedData(r, 31337, G));
    expect(await verifyIndicativeRate(r, sig, 31337, G)).toBe(true);
    expect(await verifyIndicativeRate(rate(SMART), sig, 31337, G)).toBe(false);
    // Pinned to the deployment: another guard or chain does not verify.
    expect(await verifyIndicativeRate(r, sig, 31337, "0x4444444444444444444444444444444444444444")).toBe(false);
    expect(await verifyIndicativeRate(r, sig, 84532, G)).toBe(false);
  });

  it("firm quotes take the same path", async () => {
    const c = fakeClient(true);
    const q = { sarraf: SMART } as unknown as FirmQuote;
    expect(await verifyFirmQuote(q, "0xdead", 31337, G, c)).toBe(true);
    expect(c.calls[0]!.primaryType).toBe(buildFirmQuoteTypedData(q, 31337, G).primaryType);
  });
});
