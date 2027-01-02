import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OP_LIFETIME_S, OP_NONCE_KEY } from "@dovizir/sdk";
import { sponsorMessage } from "./sponsor-message";

const PM = "0x610178dA211FEF7D417bC0e6FeD39F05609AD788";
const EP = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";

/** The chain and the bundler behind send.ts. */
const world = vi.hoisted(() => ({
  time: 1_900_000_000n,
  nonce: 4n,
  coin: 0n,
  answer: (async () => "0xhash") as (op: Record<string, string>) => Promise<string>,
  included: new Set<string>(),
  sponsored: [] as Record<string, string>[],
  selfPaid: [] as { nonce: bigint }[],
}));

vi.mock("viem", async (original) => ({
  ...(await original<typeof import("viem")>()),
  createPublicClient: () => ({
    chain: { id: 42220 },
    getBlock: async () => ({ number: 1n, timestamp: world.time, baseFeePerGas: 1n }),
    getBlockNumber: async () => 99n,
    getBalance: async () => world.coin,
    readContract: async ({ functionName }: { functionName: string }) => (functionName === "getNonce" ? world.nonce : 10n ** 18n),
  }),
}));

vi.mock("viem/account-abstraction", async (original) => ({
  ...(await original<typeof import("viem/account-abstraction")>()),
  createBundlerClient: ({ client }: { client: unknown }) => ({
    client,
    prepareUserOperation: async (p: { nonce: bigint }) => ({ sender: account.address, nonce: p.nonce, initCode: "0x", callData: "0x", signature: "0x" }),
    estimateUserOperationGas: async () => ({ preVerificationGas: 50_000n, verificationGasLimit: 100_000n, callGasLimit: 50_000n }),
    request: async ({ params }: { params: [Record<string, string>] }) => { world.sponsored.push(params[0]); return world.answer(params[0]); },
    sendUserOperation: async (p: { nonce: bigint }) => { world.selfPaid.push(p); return land("0xself"); },
    waitForUserOperationReceipt: async ({ hash }: { hash: string }) => {
      if (world.included.size && (hash === "0xhash" || hash === "0xself" || world.included.has("any"))) return { success: true, receipt: { blockNumber: 1n, transactionHash: `tx:${hash}` } };
      throw new Error("timeout");
    },
  }),
}));

const keys: unknown[] = [];
const account = {
  address: "0x1111111111111111111111111111111111111111",
  entryPoint: { address: EP, version: "0.6" },
  getNonce: async (p?: { key?: bigint }) => { keys.push(p?.key); return world.nonce; },
  signUserOperation: async () => "0x1234",
  isDeployed: async () => true,
};
/** The operation is included: its nonce is used and it has a receipt. */
const land = (hash: string) => { world.nonce++; world.included.add("any"); return hash; };
const refuse = (why: string) => async () => { throw new Error(why); };
const lost = async () => { throw Object.assign(new Error("gone"), { name: "TimeoutError" }); };

async function load() {
  vi.stubEnv("NEXT_PUBLIC_PAYMASTER_ADDRESS", PM);
  vi.stubEnv("NEXT_PUBLIC_BUNDLER_URL", "http://bundler.test");
  return (await import("./send")).sendFromAccount as unknown as (a: typeof account, c: unknown[]) => Promise<string>;
}

beforeEach(() => {
  Object.assign(world, { time: 1_900_000_000n, nonce: 4n, coin: 0n, answer: async () => land("0xhash"), included: new Set(), sponsored: [], selfPaid: [] });
  keys.length = 0;
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("sending from an account", () => {
  it("every operation has an end time and uses the one nonce key", async () => {
    const send = await load();
    expect(await send(account, [])).toBe("tx:0xhash");
    expect(BigInt(`0x${world.sponsored[0].paymasterAndData.slice(42)}`)).toBe(1_900_000_000n + OP_LIFETIME_S);
    expect(new Set(keys)).toEqual(new Set([OP_NONCE_KEY]));
  });

  it("two sends at once go one after the other, with different nonces", async () => {
    const send = await load();
    await Promise.all([send(account, []), send(account, [])]);
    expect(world.sponsored.map((o) => o.nonce)).toEqual(["0x4", "0x5"]);
  });

  it("the self-paid copy of a refused operation has the same nonce, so only one can run", async () => {
    const send = await load();
    world.coin = 1n;
    world.answer = refuse("AA33 reverted: Paymaster: tank empty");
    expect(await send(account, [])).toBe("tx:0xself");
    expect(world.sponsored[0].nonce).toBe("0x4");
    expect(world.selfPaid.map((o) => o.nonce)).toEqual([4n]);
  });

  it("a lost answer is not a failure: the operation is followed by its hash", async () => {
    const send = await load();
    world.answer = async () => { land(""); return lost(); };
    expect(await send(account, [])).toMatch(/^tx:0x[0-9a-f]{64}$/);
  });

  it("says 'try again' only after the end time has passed on the chain", async () => {
    const send = await load();
    world.answer = async () => "0xhash"; // taken, never included
    let done = false;
    const sending = send(account, []).catch((e: Error) => e.message).finally(() => { done = true; });
    await vi.advanceTimersByTimeAsync(60_000);
    world.time += OP_LIFETIME_S;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(done).toBe(false);
    world.time += 1n;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await sending).toBe(sponsorMessage("ended"));
  });
});
