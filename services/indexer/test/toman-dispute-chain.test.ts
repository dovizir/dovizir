/**
 * The toman escrow's chain reads. The dispute pages: a deal's history is read
 * in pages (public RPCs cap a query's block range, and a dispute runs for
 * days) and only the new blocks are read again. And what a silent receiver
 * leaves behind: how its events are told apart, and which parts nobody
 * confirmed.
 */
import { describe, expect, it } from "vitest";
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, toHex, type AbiEvent, type Hex, type PublicClient } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { viemAnswerChain } from "../src/toman-answers.js";
import { viemDisputeChain } from "../src/toman-disputes.js";
import { viemEscrowChain } from "../src/toman-escrow-chain.js";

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

describe("a receiver who said nothing", () => {
  const ZERO32 = `0x${"0".repeat(64)}`;
  const WAITING = 0, SENT = 1, CONFIRMED = 2, CLOSED = 5;
  /** A node holding these events and parts, asked through the real client. */
  function node(logs: [name: string, args: Record<string, unknown>][], parts: { state: number; silenceReleases: boolean }[] = []) {
    const encoded = logs.map(([name, args], i) => {
      const inputs = (tomanEscrowAbi.find((x) => x.type === "event" && x.name === name) as AbiEvent).inputs;
      const plain = inputs.filter((x) => !x.indexed);
      return {
        address: ESCROW,
        topics: encodeEventTopics({ abi: tomanEscrowAbi, eventName: name, args } as never) as Hex[],
        data: encodeAbiParameters(plain, plain.map((x) => args[x.name!])),
        blockNumber: toHex(10 + i),
        logIndex: toHex(i),
        transactionIndex: "0x0",
        blockHash: ZERO32,
        transactionHash: ZERO32,
        removed: false,
      };
    });
    const fields = (tomanEscrowAbi.find((x) => x.type === "function" && x.name === "partOf") as unknown as { outputs: { components: { name: string; type: string }[] }[] }).outputs[0]!.components;
    const empty = Object.fromEntries(fields.map(({ name, type }) => [name, type === "address" ? BY : type === "bool" ? false : type.startsWith("bytes") ? ZERO32 : Number(type.slice(4) || 256) <= 48 ? 0 : 0n]));
    const request = async ({ method, params = [] }: { method: string; params?: { topics?: (Hex | Hex[] | null)[]; data?: Hex }[] }) => {
      const q = params[0];
      if (method === "eth_blockNumber") return toHex(100);
      if (method === "eth_getBlockByNumber") return { number: toHex(100), timestamp: toHex(1_000_000), transactions: [] };
      if (method === "eth_getLogs") return encoded.filter((l) => [q!.topics![0]].flat().includes(l.topics[0]!));
      const { args } = decodeFunctionData({ abi: tomanEscrowAbi, data: q!.data! }) as { args: readonly bigint[] };
      return encodeFunctionResult({ abi: tomanEscrowAbi, functionName: "partOf", result: { ...empty, ...parts[Number(args[1])] } as never });
    };
    return createPublicClient({ transport: custom({ request: request as never }) }) as PublicClient;
  }
  const status = (partId: bigint, state: number): [string, Record<string, unknown>] => ["PartStatus", { id: 7n, partId, state, by: BY, ref: ZERO32 }];

  it("its events: marked sent, counted as received, the deal paid; the other steps are not its answer", async () => {
    const client = node([
      status(0n, SENT),
      ["ReceivedBySilence", { id: 7n, partId: 0n }],
      status(0n, CONFIRMED),
      status(1n, 3),
      ["Disputed", { id: 7n, partId: 1n, by: BY, reason: 2, drawBlock: 5n }],
      ["PartClosed", { id: 7n, partId: 1n, toPayee: 0n, toOwner: 5n }],
      ["DealPaid", { id: 7n }],
    ]);
    const { events, next } = await viemAnswerChain(client, ESCROW, ESCROW).eventsFrom(1n);
    expect(events.map((e) => [e.kind, e.partId, e.reason])).toEqual([
      ["sent", 0, 0],
      ["silence", 0, 0],
      ["confirmed", 0, 0],
      ["disputed", 1, 2],
      ["closed", 1, 0],
      ["paid", -1, 0],
    ]);
    expect(next).toBe(101n);
  });

  it("which parts nobody confirmed: counted or paid by silence; not one the receiver confirmed, one still open, or one given back", async () => {
    const client = node(
      [status(0n, CONFIRMED), status(1n, CONFIRMED), status(2n, CONFIRMED), ["PartClosed", { id: 7n, partId: 4n, toPayee: 0n, toOwner: 5n }]],
      [
        { state: CONFIRMED, silenceReleases: true },
        { state: CLOSED, silenceReleases: true },
        { state: CLOSED, silenceReleases: false },
        { state: SENT, silenceReleases: true },
        { state: CLOSED, silenceReleases: true },
        { state: WAITING, silenceReleases: false },
      ],
    );
    const parts = await viemEscrowChain(client, ESCROW).partsOf(7n, 6, 1);
    expect(parts.map((p) => [p.state, p.paid, p.bySilence])).toEqual([
      ["confirmed", false, true],
      ["closed", true, true],
      ["closed", true, false],
      ["sent", false, false],
      ["closed", false, false],
      ["waiting", false, false],
    ]);
  });

  /** One part, sent; its receiver's confirm() (which also pays the deal) is mined in block 101, after the events were answered. */
  function confirmedBetweenReads({ behind }: { behind: boolean }) {
    const before = node([status(0n, SENT)], [{ state: SENT, silenceReleases: false }]);
    const after = node([status(0n, SENT), status(0n, CONFIRMED), ["DealPaid", { id: 7n }]], [{ state: CLOSED, silenceReleases: false }]);
    let mined = false;
    const request = async (q: { method: string; params?: unknown[] }) => {
      // `behind`: the calls go to a node that is ahead of the one that answers the events.
      const old = q.method === "eth_call" ? !behind && (!mined || q.params![1] === toHex(100)) : true;
      if (q.method === "eth_getLogs") mined = true;
      return (old ? before : after).request(q as never);
    };
    return createPublicClient({ transport: custom({ request: request as never }) }) as PublicClient;
  }

  it("a part confirmed and paid while it is read: as it was at one block, never as given back", async () => {
    const [part] = await viemEscrowChain(confirmedBetweenReads({ behind: false }), ESCROW).partsOf(7n, 1, 1);
    expect([part!.state, part!.paid]).toEqual(["sent", false]);
  });

  it("a closed part whose events do not say how it closed is not answered: the next pass reads it again", async () => {
    await expect(viemEscrowChain(confirmedBetweenReads({ behind: true }), ESCROW).partsOf(7n, 1, 1)).rejects.toThrow("part 0");
  });
});
