import { describe, expect, it } from "vitest";
import type { OpsPayload } from "@/lib/ops/status";
import { bySeverity, healthLines, needAttention } from "./summary";

const coin = (n: number) => (BigInt(n) * 10n ** 18n).toString();
const w = { ops: 12, failed: 1, gas: "0" };
const healthy: OpsPayload = {
  generatedAt: 0, chainId: 31337, pushTracked: true, recoveries: [],
  paymaster: { address: "0x1", deposit: coin(500), staked: true, stake: coin(1), unstakeDelaySec: 86400, withdrawTime: 0, error: null, d1: w, d7: w, perSarraf: [], burnPerDay: "0", daysLeft: null },
  wallets: [{ role: "executor", address: "0x2", balance: coin(100_000), error: null }],
  protocol: {
    tvl: "0", floor: "0", exitFloor: "0", certifiedCount: 1, defaultSarrafCap: "0",
    pause: { paused: false, pausedUntil: 0, cooldownEndsAt: 0, canPause: true }, sarrafs: [], nearFloor: [],
  },
  indexer: { lastSyncedBlock: "10", head: "10", lag: 0, error: null },
};
const texts = (d: OpsPayload) => healthLines(d).map((l) => l.text);

describe("health in sentences", () => {
  it("says so when everything works", () => {
    const l = healthLines(healthy);
    expect(l.map((x) => x.text)).toEqual(["serverOk", "running", "reserveOk", "sendersOk", "recoveriesNone", "sarrafsOk", "traffic"]);
    expect(needAttention(l)).toBe(0);
    expect(l.at(-1)!.values).toEqual({ n: 12, failed: 1 });
  });
  it("puts a pause before a warning", () => {
    const d = { ...healthy, protocol: { ...healthy.protocol, nearFloor: ["0x3"], pause: { ...healthy.protocol.pause, paused: true, pausedUntil: 99 } } };
    const l = bySeverity(healthLines(d));
    expect(l[0]).toMatchObject({ text: "paused", level: "critical", values: { until: 99 } });
    expect(l[1]).toMatchObject({ text: "sarrafsLow", values: { n: 1 } });
    expect(needAttention(l)).toBe(2);
  });
  it("never calls unknown healthy", () => {
    const d = { ...healthy, indexer: { ...healthy.indexer, lag: null }, paymaster: { ...healthy.paymaster, deposit: null }, wallets: [{ ...healthy.wallets[0], balance: null }] };
    expect(texts(d).slice(0, 4)).toEqual(["serverUnknown", "running", "reserveUnknown", "sendersUnknown"]);
    expect(needAttention(healthLines(d))).toBe(3);
  });
  it("tells an empty reserve from a low one", () => {
    expect(texts({ ...healthy, paymaster: { ...healthy.paymaster, deposit: "0" } })).toContain("reserveEmpty");
    const low = healthLines({ ...healthy, paymaster: { ...healthy.paymaster, daysLeft: 0.6 } }).find((l) => l.text === "reserveLow");
    expect(low).toMatchObject({ level: "critical", values: { days: 0 } });
  });
  it("names full sarrafs without saying that none is", () => {
    const s = { sarraf: "0x4", name: null, certified: true, supply: "0", cap: "0", utilisationBps: 9_990, twab: "0", band: "certified" as const };
    const t = texts({ ...healthy, protocol: { ...healthy.protocol, sarrafs: [s] } });
    expect(t).toContain("sarrafsFull");
    expect(t).not.toContain("sarrafsOk");
  });
});
