// The ops sources: UserOperationEvent narrowed to our paymaster, and sources
// added to an already-synced DB backfilled from START_BLOCK.
import { describe, expect, it } from "vitest";
import { openDb, setLastBlock } from "../src/db.js";
import { buildSources, runSyncLoop, syncOnce } from "../src/sync.js";
import type { IndexerConfig } from "../src/config.js";

const Z = "0x0000000000000000000000000000000000000000" as const;
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

function cfg(): IndexerConfig {
  return {
    rpcUrl: "",
    chainId: 1,
    addresses: {
      iouToken: a(1), reservePool: a(2), insuranceFund: a(3), sarrafRegistry: a(4), memberRegistry: a(5),
      noteVault: Z, purchaseInsurance: Z, escrow: Z, usdt: a(6),
      recoveryModule: a(7), costTreasury: a(12), shopEscrow: Z, sealedPay: Z, protocolGuard: Z, paymaster: a(10), entryPoint: a(11),
    },
    protocolGuard: a(12),
    tomanEscrow: Z,
    startBlock: 100n,
    pageSize: 10_000n,
    reorgDepth: 5n,
    pollIntervalMs: 0,
    dbPath: ":memory:",
    port: 0,
    bundlerExecutor: Z,
    bundlerUtility: Z,
  };
}

function client(head: bigint) {
  const calls: { address: string; from: bigint; to: bigint; args?: unknown }[] = [];
  return {
    calls,
    getBlockNumber: async () => head,
    getBlock: async () => ({ timestamp: 0n }),
    getLogs: async (q: { address: string; fromBlock: bigint; toBlock: bigint; args?: unknown }) => {
      calls.push({ address: q.address, from: q.fromBlock, to: q.toBlock, args: q.args });
      return [];
    },
  };
}

describe("ops sources", () => {
  it("adds the v1 ops contracts; the EntryPoint is filtered by our paymaster; guard falls back to cfg.protocolGuard", () => {
    const s = buildSources(cfg());
    const by = Object.fromEntries(s.map((x) => [x.name, x]));
    expect(by.entryPoint.args).toEqual({ paymaster: a(10) });
    expect(by.entryPoint.events.map((e) => e.name)).toEqual(["UserOperationEvent"]);
    expect(by.protocolGuard.address).toBe(a(12));
    expect(by.recoveryModule.events.map((e) => e.name)).toContain("RecoveryInitiated");
    expect(by.noteVault).toBeUndefined();
  });

  it("a DB synced before the ops sources existed backfills them from START_BLOCK once", async () => {
    const db = openDb(":memory:");
    setLastBlock(db, 500n); // pre-ops DB: cursor, no 'sources' record
    const c = client(510n);
    const deps = { db, cfg: cfg(), client: c as never, sources: buildSources(cfg()) };
    await syncOnce(deps);
    const back = c.calls.filter((x) => x.from === 100n);
    expect(new Set(back.map((x) => x.address))).toEqual(new Set([a(7), a(12), a(10), a(11)]));
    expect(back.every((x) => x.to === 494n)).toBe(true);
    expect(c.calls.filter((x) => x.from === 495n)).toHaveLength(deps.sources.length);

    c.calls.length = 0;
    await syncOnce(deps);
    expect(c.calls.every((x) => x.from === 505n)).toBe(true); // no second backfill
  });

  it("a fresh DB needs no backfill", async () => {
    const db = openDb(":memory:");
    const c = client(200n);
    await syncOnce({ db, cfg: cfg(), client: c as never, sources: buildSources(cfg()) });
    expect(c.calls.every((x) => x.from === 95n && x.to === 200n)).toBe(true);
  });
});

describe("sync error log", () => {
  it("never prints the RPC URL (the paid API key) that viem embeds in errors", async () => {
    const rpc = "https://celo-mainnet.example-rpc.io/v2/SECRETAPIKEY123";
    const c = { ...cfg(), rpcUrl: rpc };
    const stop = { stopped: false };
    const lines: string[] = [];
    const failing = {
      getBlockNumber: async () => {
        stop.stopped = true;
        throw new Error(`HTTP request failed.\n\nURL: ${rpc}\nRequest body: {"method":"eth_blockNumber"}`);
      },
    };
    await runSyncLoop({ db: openDb(":memory:"), cfg: c, client: failing as never, sources: [], log: (m) => lines.push(m) }, stop);
    expect(lines.join("\n")).toMatch(/sync error: HTTP request failed/);
    expect(lines.join("\n")).not.toMatch(/SECRETAPIKEY123/);
  });
});

describe("the reorg re-scan", () => {
  it("never leaves the tail missing between two awaits (a short chain's tail is every event)", async () => {
    const { allEvents, upsertEvents } = await import("../src/db.js");
    const db = openDb(":memory:");
    upsertEvents(db, [{ contract: "sarrafRegistry", event: "Certified", blockNumber: 150, blockTime: 0, logIndex: 0, txHash: "0x1", args: { sarraf: a(9) } }]);
    setLastBlock(db, 160n);
    const seen: number[] = [];
    const c = {
      getBlockNumber: async () => 160n,
      getBlock: async () => ({ timestamp: 0n }),
      getLogs: async () => {
        seen.push(allEvents(db).length);
        await new Promise((r) => setTimeout(r, 1));
        return [];
      },
    };
    await syncOnce({ db, cfg: { ...cfg(), reorgDepth: 100n }, client: c as never, sources: buildSources(cfg()) });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((n) => n === 1)).toBe(true);
    // The re-scan found nothing at block 150 any more: that event was reorged out, and is dropped with the page.
    expect(allEvents(db)).toHaveLength(0);
  });
});

describe("a log flood (the RPC caps the results of one getLogs)", () => {
  const CAP = 20;
  type Log = { address: string; eventName: string; blockNumber: bigint; logIndex: number; transactionHash: string; args: Record<string, unknown> };
  const log = (address: string, eventName: string, block: number, logIndex: number, args: Record<string, unknown>): Log =>
    ({ address, eventName, blockNumber: BigInt(block), logIndex, transactionHash: `0x${block.toString(16)}`, args });
  // 45 logs over blocks 200..202: over the cap together, under it block by block.
  const flood = (address: string, eventName: string, args: Record<string, unknown>) =>
    Array.from({ length: 45 }, (_, i) => log(address, eventName, 200 + (i % 3), i, args));

  function capped(chain: Log[]) {
    return {
      getBlockNumber: async () => 1_000n,
      getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
      getLogs: async (q: { address?: string; event?: { name: string }; events?: { name: string }[]; fromBlock: bigint; toBlock: bigint }) => {
        const names = (q.events ?? [q.event!]).map((e) => e.name);
        const hit = chain.filter((l) =>
          (!q.address || l.address === q.address) && names.includes(l.eventName) && l.blockNumber >= q.fromBlock && l.blockNumber <= q.toBlock);
        if (hit.length > CAP) throw new Error(`query exceeds max results ${CAP}`);
        return hit;
      },
    };
  }

  it("is read in smaller block ranges: every event is indexed once and the cursor moves on", async () => {
    const { allEvents, getLastBlock } = await import("../src/db.js");
    const db = openDb(":memory:");
    const chain = [
      ...flood(a(1), "TransferSingle", { operator: a(8), from: a(8), to: a(8), id: 1n, value: 0n }),
      log(a(5), "MemberAdded", 300, 0, { member: a(9), sarraf: a(8) }),
    ];
    await expect(syncOnce({ db, cfg: cfg(), client: capped(chain) as never, sources: buildSources(cfg()) })).resolves.toBe(1_000n);
    expect(getLastBlock(db, 0n)).toBe(1_000n);
    expect(allEvents(db).filter((e) => e.event === "TransferSingle")).toHaveLength(45);
    expect(allEvents(db).filter((e) => e.event === "MemberAdded")).toHaveLength(1);
  });

  it("of approvals, which anyone can emit and nothing here reads, is not fetched at all", () => {
    const iou = buildSources(cfg()).find((s) => s.name === "iouToken")!;
    expect(iou.events.map((e) => e.name)).toEqual(expect.arrayContaining(["TransferSingle", "TransferBatch"]));
    expect(iou.events.map((e) => e.name)).not.toContain("ApprovalForAll");
  });

  it("of AddOwner from strangers does not silence a member's new-device alert", async () => {
    const owner = `0x${"11".repeat(64)}`;
    const chain = [...flood(a(8), "AddOwner", { index: 0n, owner }), log(a(9), "AddOwner", 300, 0, { index: 2n, owner })];
    const sent: unknown[][] = [];
    await syncOnce({ db: openDb(":memory:"), cfg: cfg(), client: capped(chain) as never, sources: [], notify: (...x) => void sent.push(x) });
    expect(sent).toEqual([[a(9), "device-added", undefined, { once: "chain:0x12c:0" }]]);
  });

  it("still fails the pass when one block alone is refused, and keeps the cursor", async () => {
    const { getLastBlock } = await import("../src/db.js");
    const db = openDb(":memory:");
    setLastBlock(db, 150n);
    const refusing = { ...capped([]), getLogs: async () => { throw new Error("no getLogs here"); } };
    await expect(syncOnce({ db, cfg: cfg(), client: refusing as never, sources: buildSources(cfg()) })).rejects.toThrow("no getLogs here");
    expect(getLastBlock(db, 0n)).toBe(150n);
  });
});
