// The exchange of a tank can be replaced at once, so it must not choose its own
// minimum: a hostile one that quotes next to nothing gets no signature, and one
// that lies about what it will pay cannot keep a tank that is taken back.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, parseAbi, type Hex } from "viem";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const [ME, PAYMASTER, USDT, SWAP, TREASURY, REF] = [1, 2, 3, 4, 5, 6].map(A) as [Hex, Hex, Hex, Hex, Hex, Hex];
const FAIR = 20n * 10n ** 12n; // CELO (wei) for one unit of USDT
const { chain, fuel } = vi.hoisted(() => ({ chain: { percent: 100n, tank: 0n, logs: [] as object[] }, fuel: vi.fn() }));
const read = vi.fn(async ({ address, functionName, args }: { address: Hex; functionName: string; args?: readonly bigint[] }) => {
  const n = args?.[0] ?? 0n;
  const on = (who: Hex, x: unknown) => {
    if (address !== who) throw new Error(`${functionName} asked of ${address}`);
    return x;
  };
  switch (functionName) {
    case "topUpSwap": return on(PAYMASTER, SWAP);
    case "tankOf": return on(PAYMASTER, (chain.tank += 1n));
    case "name": return "Tether USD";
    case "priceRef": return on(TREASURY, REF);
    case "minCelo": return on(REF, (n * FAIR * 97n) / 100n);
    case "celoToUsdt": return on(REF, n / FAIR);
    case "quoteUsdtToCelo": return on(SWAP, (n * FAIR * chain.percent) / 100n);
    case "quoteCeloToUsdt": return on(SWAP, ((n / FAIR) * chain.percent) / 100n);
  }
  throw new Error(functionName);
});
vi.mock("viem", async (orig) => ({ ...(await orig<object>()), createPublicClient: () => ({ readContract: read, getBlock: async () => ({ timestamp: 1n }), getBlockNumber: async () => 9n, waitForTransactionReceipt: async () => ({ logs: chain.logs }) }) }));
vi.mock("viem/account-abstraction", async (orig) => ({
  ...(await orig<object>()),
  createBundlerClient: () => ({ waitForUserOperationReceipt: async () => ({ success: true, receipt: { blockNumber: 1n, transactionHash: "0xaa" } }) }),
}));
vi.mock("@dovizir/sdk", async (orig) => ({ ...(await orig<object>()), readPaymasterCaps: async () => ({}), sendFuelUserOperation: fuel, getAddresses: () => ({ usdt: USDT }) }));
vi.mock("@/lib/embedded/passkey", () => ({ peekCredential: () => ({}), getSmartAccount: async () => ({ address: ME, isDeployed: async () => true, getNonce: async () => 1n }) }));
vi.mock("@/lib/embedded/aa-config.mjs", () => ({ resolveAaConfig: () => ({ enabled: true, bundlerUrls: ["http://bundler.test"] }) }));
import { sendFuel } from "@/lib/embedded/send";
import { BAD_PRICE, NO_PRICE, takeBackCalls, takeBackMinimum } from "./price";

const added = parseAbi(["event FuelAdded(address indexed sarraf, uint256 usdtAmount, uint256 celoAmount)"]);
chain.logs = [{ address: PAYMASTER, topics: encodeEventTopics({ abi: added, args: { sarraf: ME } }), data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 1n]) }];
const pc = { readContract: read } as never;
beforeEach(() => {
  chain.percent = 100n;
  fuel.mockReset().mockImplementation(async (a) => {
    a.onSigned({ hash: `0x${"1".repeat(64)}`, nonce: 0n, validUntil: 9n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
    return "0x01";
  });
  vi.stubEnv("NEXT_PUBLIC_PAYMASTER_ADDRESS", PAYMASTER);
  vi.stubEnv("NEXT_PUBLIC_COST_TREASURY_ADDRESS", TREASURY);
});

describe("adding to the tank", () => {
  const HUNDRED = 100_000_000n;
  it("an honest exchange: signs 98% of its quote", async () => {
    await sendFuel(HUNDRED);
    expect(fuel.mock.calls[0]![0].minCeloOut).toBe((HUNDRED * FAIR * 98n) / 100n);
  });
  it("a quote just above the least: signs the least of the average price, not 98% of the quote", async () => {
    chain.percent = 98n;
    await sendFuel(HUNDRED);
    expect(fuel.mock.calls[0]![0].minCeloOut).toBe((HUNDRED * FAIR * 97n) / 100n);
  });
  it("a replaced exchange that quotes next to nothing: nothing is signed", async () => {
    chain.percent = 1n;
    await expect(sendFuel(HUNDRED)).rejects.toThrow(BAD_PRICE);
    expect(fuel).not.toHaveBeenCalled();
  });
  it("no price to hold it to: nothing is signed, and it is not 'try again later'", async () => {
    vi.stubEnv("NEXT_PUBLIC_COST_TREASURY_ADDRESS", "");
    await expect(sendFuel(HUNDRED)).rejects.toThrow(NO_PRICE);
    expect(fuel).not.toHaveBeenCalled();
  });
});

describe("taking the tank back", () => {
  const TANK = 2_000n * 10n ** 18n;
  it("is held to the average price too", async () => {
    expect(await takeBackMinimum(pc, SWAP, TANK, 10n ** 18n)).toBe(((TANK - 10n ** 18n) / FAIR) * 98n / 100n);
    chain.percent = 0n;
    await expect(takeBackMinimum(pc, SWAP, TANK, 10n ** 18n)).rejects.toThrow(BAD_PRICE);
  });
  it("ends with a transfer to itself that only works if the USDT came", () => {
    const calls = takeBackCalls({ paymaster: PAYMASTER, swap: SWAP, usdt: USDT, me: ME, held: 7n, least: 90n });
    expect(calls.map((c) => c.to)).toEqual([PAYMASTER, SWAP, USDT]);
    expect(decodeFunctionData({ abi: erc20Abi, data: calls[2]!.data })).toEqual({ functionName: "transfer", args: [ME, 97n] });
  });
});
