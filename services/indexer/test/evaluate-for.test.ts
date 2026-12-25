/**
 * Audit D-B: SarrafRegistry.evaluateFor lets the maintainer drop a drained sarraf's
 * certification. On-chain it emits the SAME Decertified event (plus an
 * EvaluatedFor breadcrumb), so the indexer must flip the desk, stop serving
 * its profile, drop it from the certified list, and use the $1k-floored band.
 */
import { describe, expect, it } from "vitest";
import { sarrafRegistryAbi } from "@dovizir/sdk";
import * as d from "../src/derive.js";
import { profileFor } from "../src/profiles.js";
import { sarrafView } from "../src/store.js";
import { buildSources } from "../src/sync.js";
import type { IndexedEvent } from "../src/types.js";
import { demoLoopEvents, SARRAF, SARRAF_2 } from "./fixtures.js";

const STRANGER = "0x00000000000000000000000000000000000000aa";
const reg = (event: string, args: Record<string, string>, n: number): IndexedEvent => ({
  contract: "sarrafRegistry",
  event,
  blockNumber: 9_000 + n,
  blockTime: 9_000_000 + n,
  logIndex: 0,
  txHash: "0x" + n.toString(16).padStart(64, "0"),
  args,
});

function decertifiedByStranger(): IndexedEvent[] {
  return [
    ...demoLoopEvents(),
    reg("Certified", { sarraf: SARRAF_2 }, 1),
    reg("EvaluatedFor", { sarraf: SARRAF, caller: STRANGER, lowStreak: "1" }, 2),
    reg("EvaluatedFor", { sarraf: SARRAF, caller: STRANGER, lowStreak: "2" }, 3),
    reg("Decertified", { sarraf: SARRAF }, 4),
    reg("EvaluatedFor", { sarraf: SARRAF, caller: STRANGER, lowStreak: "0" }, 5),
  ];
}

describe("evaluateFor (D-B)", () => {
  it("the sync loop subscribes to Decertified and EvaluatedFor on the registry", () => {
    const zero = "0x0000000000000000000000000000000000000000" as const;
    const cfg = {
      addresses: {
        iouToken: zero,
        reservePool: zero,
        insuranceFund: zero,
        sarrafRegistry: "0x0000000000000000000000000000000000000002",
        memberRegistry: zero,
        noteVault: zero,
        escrow: zero,
      },
    } as unknown as Parameters<typeof buildSources>[0];
    const names = buildSources(cfg).find((s) => s.name === "sarrafRegistry")!.events.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(["Certified", "Decertified", "EvaluatedFor"]));
    expect(sarrafRegistryAbi.some((x) => x.type === "function" && x.name === "evaluateFor")).toBe(true);
  });

  it("a third-party Decertified flips the desk and hides its profile", () => {
    const events = decertifiedByStranger();
    expect(d.certStatus(events, SARRAF)).toBe(false);
    expect(sarrafView(events, SARRAF, 9_100_000).certifiedOnChain).toBe(false);
    expect(profileFor({ [SARRAF]: { name: "Desk A" } }, SARRAF, d.certStatus(events, SARRAF))).toBeNull();
  });

  it("the certified list (migrate targets) drops it and keeps the others", () => {
    expect(d.certifiedSarrafs(demoLoopEvents())).toEqual([SARRAF]);
    expect(d.certifiedSarrafs(decertifiedByStranger())).toEqual([SARRAF_2]);
  });

  it("the exit band has the same $1k base as entry (never below $900)", () => {
    expect(d.effectiveFloor(0n)).toBe(d.MIN_ENTRY_TWAB);
    expect(d.exitFloor(d.effectiveFloor(0n))).toBe(900_000_000n);
    expect(d.effectiveFloor(5_000_000_000n)).toBe(5_000_000_000n);
    // A sarraf whose TWAB collapsed to 0 with a collapsed floor is below-floor, not "certified".
    expect(d.certBand(0n, d.effectiveFloor(0n))).toBe("below-floor");
  });
});
