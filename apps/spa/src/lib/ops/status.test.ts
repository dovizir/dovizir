import { describe, expect, it } from "vitest";
import {
  coin, explorerBase, indexerLevel, paymasterLevel, payoutLevel, protocolLevel, recoveryLevel, splitDuration,
  utilisationLevel, walletLevel, worst, type OpsPayload, type OpsRecovery,
} from "./status";
import { OPS_THRESHOLDS as T } from "./thresholds";

const E18 = 10n ** 18n;
const rec = (o: Partial<OpsRecovery>): OpsRecovery => ({
  account: "0x1", handle: null, sarraf: "0x2", sarrafName: null, startedAt: 0, executesAt: 0,
  secondsLeft: 48 * 3600, status: "pending", txHash: "0x3", push: null, ...o,
});
const pm = (deposit: bigint | null, daysLeft: number | null) =>
  ({ deposit: deposit?.toString() ?? null, daysLeft }) as OpsPayload["paymaster"];

describe("ops status rules", () => {
  it("recoveries: pending = warn, under 24h or past the window = critical", () => {
    expect(recoveryLevel(rec({}))).toBe("warn");
    expect(recoveryLevel(rec({ secondsLeft: T.recovery.criticalHoursLeft * 3600 - 1 }))).toBe("critical");
    expect(recoveryLevel(rec({ status: "executable", secondsLeft: 0 }))).toBe("critical");
    expect(recoveryLevel(rec({ status: "executing", secondsLeft: 0 }))).toBe("critical");
  });

  it("paymaster: days of burn, unknown on a failed read, empty deposit is critical", () => {
    expect(paymasterLevel(pm(null, null))).toBe("unknown");
    expect(paymasterLevel(pm(100n * E18, null))).toBe("ok");
    expect(paymasterLevel(pm(0n, null))).toBe("critical");
    expect(paymasterLevel(pm(E18, 30))).toBe("ok");
    expect(paymasterLevel(pm(E18, 10))).toBe("warn");
    expect(paymasterLevel(pm(E18, 3))).toBe("critical");
  });

  it("wallets by role", () => {
    const w = (role: "executor" | "utility", v: bigint | null) => ({ role, address: "0x1", balance: v?.toString() ?? null, error: null });
    expect(walletLevel(w("executor", 50n * E18))).toBe("ok");
    expect(walletLevel(w("executor", 30n * E18))).toBe("warn");
    expect(walletLevel(w("executor", 10n * E18))).toBe("critical");
    expect(walletLevel(w("utility", 8n * E18))).toBe("warn");
    expect(walletLevel(w("utility", null))).toBe("unknown");
  });

  it("payouts, utilisation, pause, lag", () => {
    expect(payoutLevel({ secondsLeft: 3 * 86400 } as never)).toBe("warn");
    expect(payoutLevel({ secondsLeft: 3600 } as never)).toBe("critical");
    expect(utilisationLevel(7999)).toBe("ok");
    expect(utilisationLevel(8000)).toBe("warn");
    expect(utilisationLevel(9500)).toBe("critical");
    const base = { pause: { paused: false }, nearFloor: [], sarrafs: [{ utilisationBps: 100 }] } as never as OpsPayload["protocol"];
    expect(protocolLevel(base)).toBe("ok");
    expect(protocolLevel({ ...base, nearFloor: ["0x1"] })).toBe("warn");
    expect(protocolLevel({ ...base, pause: { ...base.pause, paused: true } })).toBe("critical");
    expect(indexerLevel({ lag: 3 } as never)).toBe("ok");
    expect(indexerLevel({ lag: 30 } as never)).toBe("warn");
    expect(indexerLevel({ lag: 51 } as never)).toBe("critical");
    expect(indexerLevel({ lag: null } as never)).toBe("unknown");
  });

  it("helpers", () => {
    expect(worst("ok", "unknown", "warn")).toBe("warn");
    expect(coin(((15n * E18) / 10n).toString())).toBe(1.5);
    expect(splitDuration(2 * 86400 + 3 * 3600 + 125)).toEqual({ d: 2, h: 3, m: 2 });
    expect(explorerBase(42220)).toBe("https://celoscan.io");
    expect(explorerBase(31337)).toBeNull();
  });
});
