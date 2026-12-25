/**
 * Audit D-A: ReservePool.withdrawExcess emits ExcessWithdrawn(sarraf, amount, fee).
 * Backing (not outstanding) drops, the floor input drops, and the desk ledger
 * shows the withdrawal with its fee.
 */
import { describe, expect, it } from "vitest";
import { reservePoolAbi } from "@dovizir/sdk";
import { sarrafActivity } from "../src/activity.js";
import * as d from "../src/derive.js";
import { buildSources } from "../src/sync.js";
import type { IndexedEvent } from "../src/types.js";
import { demoLoopEvents, SARRAF } from "./fixtures.js";

const withdrawn = (amount: string, fee: string, blockTime = 900_000): IndexedEvent => ({
  contract: "reservePool",
  event: "ExcessWithdrawn",
  blockNumber: 5_000,
  blockTime,
  logIndex: 0,
  txHash: "0x" + "e".repeat(64),
  args: { sarraf: SARRAF, amount, fee },
});

describe("ExcessWithdrawn", () => {
  it("is in the SDK ABI the sync loop subscribes to", () => {
    const ev = reservePoolAbi.find((x) => x.type === "event" && x.name === "ExcessWithdrawn");
    expect(ev).toBeTruthy();
    const zero = "0x0000000000000000000000000000000000000000" as const;
    const cfg = {
      addresses: {
        iouToken: zero,
        reservePool: "0x0000000000000000000000000000000000000001",
        insuranceFund: zero,
        sarrafRegistry: zero,
        memberRegistry: zero,
        noteVault: zero,
        escrow: zero,
      },
    } as unknown as Parameters<typeof buildSources>[0];
    const pool = buildSources(cfg).find((s) => s.name === "reservePool")!;
    expect(pool.events.map((e) => e.name)).toContain("ExcessWithdrawn");
  });

  it("lowers backing only; outstanding is untouched", () => {
    const before = d.sarrafBacking(demoLoopEvents(), SARRAF);
    const after = d.sarrafBacking([...demoLoopEvents(), withdrawn("100000000000", "900000000")], SARRAF);
    expect(after.backing).toBe(before.backing - 100_000_000_000n);
    expect(after.outstanding).toBe(before.outstanding);
  });

  it("lowers totalDeposits, the floor, network backing and the TWAB checkpoints", () => {
    const events = [...demoLoopEvents(), withdrawn("100000000000", "900000000")];
    expect(d.totalDeposits(events)).toBe(d.totalDeposits(demoLoopEvents()) - 100_000_000_000n);
    expect(d.certificationFloor(events)).toBe(d.totalDeposits(events) / 5n);
    expect(BigInt(d.networkStats(events).totalBacking)).toBe(
      BigInt(d.networkStats(demoLoopEvents()).totalBacking) - 100_000_000_000n,
    );
    const cps = d.backingCheckpoints(events, SARRAF);
    expect(cps.at(-1)).toEqual({ timestamp: 900_000, balance: d.sarrafBacking(events, SARRAF).backing });
  });

  it("shows on the desk ledger with its fee", () => {
    const a = sarrafActivity([...demoLoopEvents(), withdrawn("100000000000", "900000000")], SARRAF);
    expect(a.history[0]).toMatchObject({ kind: "withdraw-excess", amount: "100000000000", fee: "900000000" });
    expect(a.history[0].counterparty).toBeUndefined();
  });
});
