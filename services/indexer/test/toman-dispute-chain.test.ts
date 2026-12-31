/**
 * The dispute pages' chain reads: a deal's history is read in pages (public
 * RPCs cap a query's block range, and a dispute runs for days) and only the
 * new blocks are read again.
 */
import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, toHex, type Hex, type PublicClient } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { viemDisputeChain } from "../src/toman-disputes.js";

const ESCROW = "0x00000000000000000000000000000000000e5c20" as const;
const BY = "0x1111111111111111111111111111111111111111";

function fakeClient(head: { n: bigint }, events: { block: bigint; hash: Hex }[]) {
  const queries: [bigint, bigint][] = [];
  const client = {
    getBlockNumber: async () => head.n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: 1_000_000n + blockNumber }),
    request: async ({ method, params }: { method: string; params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
      if (method !== "eth_getLogs") throw new Error(method);
      const from = BigInt(params[0].fromBlock), to = BigInt(params[0].toBlock);
      if (to - from + 1n > 5_000n) throw new Error("block range too large");
      queries.push([from, to]);
      return events
        .filter((e) => e.block >= from && e.block <= to)
        .map((e, i) => ({
          topics: encodeEventTopics({ abi: tomanEscrowAbi, eventName: "Evidence", args: { id: 7n, by: BY } }),
          data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [0n, e.hash]),
          blockNumber: toHex(e.block),
          logIndex: toHex(i),
          transactionHash: toHex(e.block, { size: 32 }),
        }));
    },
  };
  return { client: client as unknown as PublicClient, queries };
}

describe("dispute chain reads", () => {
  it("reads a deal's events over a long range in pages, then only the new blocks", async () => {
    const head = { n: 120_000n };
    const h = (n: number) => toHex(n, { size: 32 });
    const events = [{ block: 1_000n, hash: h(1) }, { block: 60_000n, hash: h(2) }, { block: 119_999n, hash: h(3) }];
    const { client, queries } = fakeClient(head, events);
    const chain = viemDisputeChain(client, ESCROW, 31337);
    const first = await chain.logs(7n, 900);
    expect(first.map((l) => l.args.hash)).toEqual([h(1), h(2), h(3)]);
    expect(queries.every(([a, b]) => b - a < 5_000n)).toBe(true);
    expect(queries[0]![0]).toBe(900n);
    // New events: only the blocks after the last safe one are read again, with no duplicates.
    events.push({ block: 120_500n, hash: h(4) });
    head.n = 121_000n;
    queries.length = 0;
    const second = await chain.logs(7n, 900);
    expect(second.map((l) => l.args.hash)).toEqual([h(1), h(2), h(3), h(4)]);
    expect(queries[0]![0]).toBeGreaterThan(119_000n);
  });
});
