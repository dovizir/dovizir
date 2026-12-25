// "A new device can now spend your money": AddOwner on any account pushes the
// account's own subscriptions, once, for passkeys only.
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { syncOnce } from "../src/sync.js";
import type { IndexerConfig } from "../src/config.js";

const ACCOUNT = `0x${"ab".repeat(20)}`;
const passkey = `0x${"11".repeat(64)}`;
const moduleOwner = `0x${"00".repeat(12)}${"cc".repeat(20)}`;
const cfg = { rpcUrl: "", startBlock: 1n, pageSize: 10_000n, reorgDepth: 5n } as IndexerConfig;

const log = (index: bigint, owner: string, logIndex: number) => ({
  address: ACCOUNT, args: { index, owner }, blockNumber: 99n, logIndex, transactionHash: "0x01",
});

function deps(logs: unknown[] | Error, age = 0) {
  const sent: unknown[][] = [];
  const client = {
    getBlockNumber: async () => 100n,
    getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000) - age) }),
    getLogs: async () => {
      if (logs instanceof Error) throw logs;
      return logs;
    },
  };
  const run = () =>
    syncOnce({ db: openDb(":memory:"), cfg, client: client as never, sources: [], notify: (...a) => void sent.push(a) });
  return { sent, run };
}

describe("device-added alerts", () => {
  it("pushes a new passkey owner, keyed once per log", async () => {
    const d = deps([log(2n, passkey, 7)]);
    await d.run();
    expect(d.sent).toEqual([[ACCOUNT, "device-added", undefined, { once: "chain:0x01:7" }]]);
  });
  it("account creation (index 0, the RecoveryModule) and stale logs stay silent", async () => {
    const created = deps([log(0n, passkey, 1), log(1n, moduleOwner, 2)]);
    await created.run();
    expect(created.sent).toEqual([]);
    const stale = deps([log(2n, passkey, 1)], 7200);
    await stale.run();
    expect(stale.sent).toEqual([]);
  });
  it("an RPC that refuses the query does not stall the sync", async () => {
    await expect(deps(new Error("no address-less getLogs")).run()).resolves.toBe(100n);
  });
});
