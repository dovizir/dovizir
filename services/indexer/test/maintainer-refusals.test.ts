// The refused judges are read from the chain here, not by the general sync:
// bounded to 31 days, in small ranges, once, across restarts and reorgs.
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, custom, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, numberToHex, pad, toFunctionSelector, type Hex } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { CLAIMS_READ, viemMaintainerChain, viemRefusalChain } from "../src/maintainer-chain.js";
import { createRefusals, REFUSAL_PAGE, REFUSAL_PAGES_PER_PASS, REFUSAL_WINDOW_S, type RefusalChain } from "../src/maintainer-refusals.js";
import { costClaimViews } from "../src/ops-abi.js";

const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const BY = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const JUDGE = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const ZERO = "0x0000000000000000000000000000000000000000";

/** One block a second, block 0 at time 0. */
function fakeChain(head: bigint, startBlock = 0n) {
  const state = { head, logs: [] as { block: bigint; logIndex: number; dealId: string }[], down: false, ranges: [] as [bigint, bigint][], times: 0 };
  const chain: RefusalChain = {
    address: ESCROW,
    startBlock,
    head: async () => { if (state.down) throw new Error("rpc"); return { number: state.head, timestamp: Number(state.head) }; },
    timeOf: async (b) => (state.times++, Number(b)),
    logs: async (from, to) => {
      if (state.down) throw new Error("rpc");
      state.ranges.push([from, to]);
      return state.logs.filter((l) => l.block >= from && l.block <= to).map((l) => ({ ...l, by: BY.toUpperCase().replace("0X", "0x"), refused: JUDGE }));
    },
  };
  const add = (block: bigint, dealId: string, logIndex = 0) => state.logs.push({ block, logIndex, dealId });
  return { state, chain, add };
}
const W = BigInt(REFUSAL_WINDOW_S);
const deals = (r: { refusals: { dealId: string }[] }) => r.refusals.map((x) => x.dealId);

describe("refused judges", () => {
  it("only the last 31 days, in ranges of 5,000 blocks, so many per pass", async () => {
    const head = 3n * W;
    const f = fakeChain(head);
    f.add(head - W - 20_000n, "old");
    f.add(head - W + 10n, "first");
    f.add(head - 5n, "last");
    const r = createRefusals(openDb(":memory:"), f.chain);
    const a = await r.read();
    expect(a).toMatchObject({ complete: false, failed: false });
    expect(deals(a)).toEqual(["first"]);
    expect(f.state.ranges).toHaveLength(REFUSAL_PAGES_PER_PASS);
    expect(f.state.times).toBeLessThan(20); // the start is found by halving
    let passes = 1;
    let last = a;
    while (!last.complete) { last = await r.read(); passes++; }
    expect(last.refusals).toEqual([
      { dealId: "first", by: BY, refused: JUDGE, at: Number(head - W + 10n) },
      { dealId: "last", by: BY, refused: JUDGE, at: Number(head - 5n) },
    ]);
    expect(passes).toBe(Math.ceil(f.state.ranges.length / REFUSAL_PAGES_PER_PASS));
    expect(f.state.ranges[0][0]).toBeGreaterThan(head - W - REFUSAL_PAGE);
    expect(f.state.ranges[0][0]).toBeLessThanOrEqual(head - W);
    for (const [i, [from, to]] of f.state.ranges.entries()) {
      expect(to - from).toBeLessThan(REFUSAL_PAGE);
      if (i) expect(from).toBe(f.state.ranges[i - 1][1] + 1n); // no gap, nothing twice
    }
  });
  it("never before the start block", async () => {
    const f = fakeChain(100_000n, 97_000n);
    await createRefusals(openDb(":memory:"), f.chain).read();
    expect(f.state.ranges).toEqual([[97_000n, 100_000n]]);
  });
  it("a restart reads only what is new, and drops what became too old", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "refusals-")), "i.db");
    const f = fakeChain(50_000n);
    f.add(40_000n, "a");
    const before = openDb(path);
    expect(deals(await createRefusals(before, f.chain).read())).toEqual(["a"]);
    before.close();

    f.state.ranges = [];
    f.state.head = 50_100n;
    f.add(50_050n, "b");
    const db = openDb(path);
    const r = createRefusals(db, f.chain);
    expect(deals(await r.read())).toEqual(["a", "b"]);
    expect(f.state.ranges).toEqual([[50_000n - 11n, 50_100n]]);

    f.state.head = 40_001n + W;
    let last = await r.read();
    while (!last.complete) last = await r.read();
    expect(deals(last)).toEqual(["b"]);
  });
  it("off for longer than the window: it starts at the window, not where it stopped", async () => {
    const f = fakeChain(1_000n);
    const r = createRefusals(openDb(":memory:"), f.chain);
    await r.read();
    f.state.ranges = [];
    f.state.head = 5n * W;
    await r.read();
    expect(f.state.ranges[0][0]).toBeGreaterThan(4n * W - REFUSAL_PAGE);
  });
  it("a reorg replaces the newest ones", async () => {
    const f = fakeChain(20_000n);
    f.add(19_000n, "stays");
    f.add(19_995n, "gone");
    const r = createRefusals(openDb(":memory:"), f.chain);
    expect(deals(await r.read())).toEqual(["stays", "gone"]);
    f.state.logs = [f.state.logs[0]];
    f.add(19_997n, "new");
    f.state.head = 20_001n;
    expect(deals(await r.read())).toEqual(["stays", "new"]);
  });
  it("a chain that does not answer: what was read stays, and it says so", async () => {
    const f = fakeChain(20_000n);
    f.add(19_000n, "a");
    const r = createRefusals(openDb(":memory:"), f.chain);
    await r.read();
    f.state.down = true;
    const x = await r.read();
    expect([deals(x), x.complete, x.failed]).toEqual([["a"], false, true]);
    f.state.down = false;
    expect(await r.read()).toMatchObject({ complete: true, failed: false });
  });
  it("another escrow starts over", async () => {
    const db = openDb(":memory:");
    const f = fakeChain(20_000n);
    f.add(19_000n, "a");
    await createRefusals(db, f.chain).read();
    const g = fakeChain(20_000n);
    g.chain.address = JUDGE;
    expect(deals(await createRefusals(db, g.chain).read())).toEqual([]);
    expect(g.state.ranges[0][0]).toBe(0n);
  });
});

// ------------------------------------------- the same reads, as a node answers them

const REGISTRY = "0x1111111111111111111111111111111111111111";
const COSTS = "0x2222222222222222222222222222222222222222";

describe("reading the chain", () => {
  type Call = { method: string; params: never[] };
  const client = (answer: (c: Call) => unknown) =>
    createPublicClient({ transport: custom({ request: async (c: unknown) => answer(c as Call) }, { retryCount: 0 }) });

  it("decodes JudgeRefused logs by the escrow's own ABI", async () => {
    const topics = encodeEventTopics({ abi: tomanEscrowAbi, eventName: "JudgeRefused", args: { id: 7n, by: BY } });
    const data = encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint64" }], [2n, JUDGE, 99n]);
    const asked: unknown[] = [];
    const c = viemRefusalChain(
      client(({ method, params }) => {
        if (method === "eth_getLogs") {
          asked.push(params[0]);
          return [{ address: ESCROW, topics, data, blockNumber: "0x10", logIndex: "0x3", transactionHash: pad("0x1"), transactionIndex: "0x0", blockHash: pad("0x2"), removed: false }];
        }
        return { number: "0x20", timestamp: "0x64", transactions: [] };
      }),
      ESCROW,
      5n,
    );
    expect(await c.logs(1n, 32n)).toEqual([{ dealId: "7", by: expect.stringMatching(new RegExp(BY, "i")), refused: expect.stringMatching(new RegExp(JUDGE, "i")), block: 16n, logIndex: 3 }]);
    expect(asked).toMatchObject([{ address: ESCROW, fromBlock: "0x1", toBlock: "0x20", topics: [topics[0]] }]);
    expect(await c.head()).toEqual({ number: 32n, timestamp: 100 });
    expect(await c.timeOf(16n)).toBe(100);
  });

  it("the approver, and the claims still to settle", async () => {
    const claim = (o: object) => ({
      filedAt: 1_000n, withdrawn: false, votable: false, standing: 0, noStanding: 0, amount: 100n, paid: 0n, no: 0n, totalBacking: 0n,
      docHash: pad("0x1"), link: "https://x.example", note: "", ...o,
    });
    const claims = [claim({}), claim({ paid: 100n }), claim({ withdrawn: true }), claim({ paid: 40n }), claim({ votable: true })];
    let first = 0n;
    let approver = BY;
    const value = (data: Hex): Hex => {
      const name = (["funds", "firstOpenClaim", "claimCount", "claimAt", "isRejected", "VOTING_PERIOD"] as const).find(
        (n) => toFunctionSelector(costClaimViews.find((x) => x.name === n)!) === data.slice(0, 10),
      )!;
      const id = data.length > 10 ? Number(BigInt(`0x${data.slice(10)}`)) : 0;
      const result = { funds: 55n, firstOpenClaim: first, claimCount: BigInt(claims.length), claimAt: claims[id], isRejected: id === 4, VOTING_PERIOD: 604_800n }[name];
      return encodeFunctionResult({ abi: costClaimViews, functionName: name, result } as never);
    };
    const node = client(({ method, params }) => {
      if (method === "eth_blockNumber") return numberToHex(12);
      if (method !== "eth_call") return { number: "0xc", timestamp: "0x64", transactions: [] };
      const { to, data } = params[0] as { to: string; data: Hex };
      return to === REGISTRY ? pad(approver as Hex) : value(data);
    });
    const c = viemMaintainerChain(node, { sarrafRegistry: REGISTRY, costTreasury: COSTS });
    expect([await c.head(), await c.headTime(), await c.approver(), await c.claims!.funds()]).toEqual([12n, 100, BY, 55n]);
    const base = { amount: 100n, paid: 0n, endsAt: 605_800, rejected: false };
    expect(await c.claims!.unsettled()).toEqual([{ ...base, id: 0 }, { ...base, id: 3, paid: 40n }, { ...base, id: 4, rejected: true }]);
    first = 3n;
    expect((await c.claims!.unsettled()).map((x) => x.id)).toEqual([3, 4]);
    claims.push(...Array.from({ length: 50 }, () => claim({})));
    expect(await c.claims!.unsettled()).toHaveLength(CLAIMS_READ);
    // Withdrawn and paid ones do not take the place of an open one behind them.
    claims.splice(0, claims.length, ...Array.from({ length: 45 }, (_, i) => claim(i % 2 ? { withdrawn: true } : { paid: 100n })), claim({}));
    first = 0n;
    expect((await c.claims!.unsettled()).map((x) => x.id)).toEqual([45]);
    approver = ZERO;
    expect(await c.approver()).toBeNull();
    const none = viemMaintainerChain(node, { sarrafRegistry: ZERO, costTreasury: ZERO });
    expect([await none.approver(), none.claims]).toEqual([null, null]);
  });
});
