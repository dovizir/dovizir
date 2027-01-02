/**
 * The keeper over RPC: whatever the nodes behind one address do, it decides
 * from one block. A payment the recipient can take is opened, never returned.
 */
import { describe, expect, it } from "vitest";
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sealedPayAbi } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { createSeal, initSealedPaySchema, liveSeals, SealKeeper, type SealStep } from "../src/sealed-pay.js";
import { lastSecond, viemSealChain } from "../src/sealed-pay-chain.js";

type Hex = `0x${string}`;
const CHAIN = 31337;
const SEALED = "0x5ea1ed0000000000000000000000000000005ea1" as Hex;
const IOU = "0x1111111111111111111111111111111111111111" as Hex;
const PAYMASTER = "0x2222222222222222222222222222222222222222" as Hex;
const FACTORY_ABI = parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]);
const OURS = "0x3333333333333333333333333333333333333333" as Hex;
const NOW = 1_800_000_000;
const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const lc = (a: string) => a.toLowerCase();

interface World {
  /** Block = second. Node 0 has the newest; node 1 is `lag` blocks behind. */
  head: number;
  lag: number;
  random: () => number;
  key: Hex;
  paidAt: number;
  /** Would the recipient take it? */
  takes: boolean;
  opener: Hex;
}

/** One RPC address with two nodes behind it: each request goes to either, and
 *  each answers from the blocks it has, as real ones do. */
function rpc(w: World) {
  const asked = new Set<number>();
  const revert = (reason: string) => {
    const data = encodeAbiParameters([{ type: "string" }], [reason]);
    return Object.assign(new Error(`execution reverted: ${reason}`), { code: 3, data: `0x08c379a0${data.slice(2)}` });
  };
  const request = async ({ method, params }: { method: string; params?: any }) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const head = w.head - (w.random() < 0.5 ? 0 : w.lag);
    if (method === "eth_chainId") return hex(CHAIN);
    if (method === "eth_getBlockByNumber")
      return { number: hex(head), timestamp: hex(head), transactions: [], hash: `0x${"1".repeat(64)}`, baseFeePerGas: "0x1" };
    if (method !== "eth_call") throw new Error(`unexpected ${method}`);
    const [{ to, data }, tag] = params;
    const block = tag === undefined || tag === "latest" ? head : Number(tag);
    if (block > head) throw Object.assign(new Error("header not found"), { code: -32000 });
    const paid = block >= w.paidAt;
    if (lc(to) === SEALED) {
      const call = decodeFunctionData({ abi: sealedPayAbi, data });
      if (call.functionName === "opener") return encodeFunctionResult({ abi: sealedPayAbi, functionName: "opener", result: w.opener });
      if (paid) asked.add(block);
      if (call.functionName === "statesOf")
        return encodeFunctionResult({ abi: sealedPayAbi, functionName: "statesOf", result: (call.args![0] as Hex[]).map((k) => (paid && k === w.key ? BigInt(w.paidAt + 600) : 0n)) });
      if (!paid) throw revert("Sealed: nothing to return");
      return "0x";
    }
    if (lc(to) === IOU) {
      if (!paid) throw revert("IouToken: insufficient balance"); // the contract's own
      if (!w.takes) throw revert("IouToken: set up recovery first");
      asked.add(block);
      return "0x";
    }
    if (lc(to) === PAYMASTER) return encodeAbiParameters([{ type: "uint256" }], [1_000_000n]); // its caps
    return encodeFunctionResult({ abi: FACTORY_ABI, functionName: "getAddress", result: OURS }); // the smart account's factory
  };
  return { request, asked };
}

function seeded(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}

function real(w: World) {
  const node = rpc(w);
  const client = createPublicClient({ transport: custom({ request: node.request as never }, { retryCount: 0 }) });
  const chain = viemSealChain({ client, chainId: CHAIN, sealedPay: SEALED, iou: IOU, paymaster: PAYMASTER, bundlerUrl: "http://127.0.0.1:1", key: generatePrivateKey() });
  return { node, chain };
}

/** One payment, looked at every second until something is sent. */
async function onePayment(random: () => number, lag: number, takes = true) {
  const db = openDb(":memory:");
  initSealedPaySchema(db);
  createSeal(db, { chainId: CHAIN, contract: SEALED }, { payer: fresh(), recipient: fresh(), id: 77n, amount: 5_000_000n }, NOW);
  const w: World = { head: NOW, lag, random, key: liveSeals(db)[0]!.key, paidAt: NOW + 2, takes, opener: OURS };
  const { node, chain } = real(w);
  const sent: SealStep[] = [];
  chain.send = async (step) => void sent.push(step);
  const keeper = new SealKeeper({ db, chain, now: () => w.head, ms: () => w.head * 1000 });
  while (sent.length === 0 && w.head < NOW + 400) {
    w.head += 1;
    node.asked.clear();
    await keeper.tick();
  }
  db.close();
  return { step: sent[0], blocks: node.asked.size, seconds: w.head - w.paidAt };
}

describe("one RPC address, nodes one block apart", () => {
  it("opens every payment the recipient can take, each decided from one block", async () => {
    const random = seeded(146);
    for (let i = 0; i < 150; i++) {
      const r = await onePayment(random, 1);
      expect(r).toMatchObject({ step: "open", blocks: 1 });
      expect(r.seconds).toBeLessThan(120);
    }
  }, 120_000);

  it("still returns one the recipient would refuse", async () => {
    const random = seeded(7);
    for (let i = 0; i < 30; i++) expect((await onePayment(random, 1, false)).step).toBe("refund");
    expect((await onePayment(random, 0, false)).seconds).toBe(0);
  }, 60_000);
});

describe("the opener", () => {
  it("reads the account the contract names and the one this server opens from", async () => {
    const other = fresh();
    const { chain } = real({ head: NOW, lag: 0, random: () => 0, key: "0x", paidAt: 0, takes: true, opener: other });
    expect(await chain.openers()).toEqual({ named: other, ours: OURS });
  });
});

describe("when a step ends", () => {
  it("after five minutes, and an opening never in the second from which the money goes back", () => {
    expect(lastSecond(1_000n)).toBe(1_300n);
    expect(lastSecond(1_000n, 1_600n)).toBe(1_300n);
    expect(lastSecond(1_000n, 1_300n)).toBe(1_299n);
    expect(lastSecond(1_000n, 1_200n)).toBe(1_199n);
  });
});
