import { describe, expect, it } from "vitest";
import * as d from "../src/derive.js";
import { sarrafActivity } from "../src/activity.js";
import { opsFromEvents } from "../src/ops.js";
import type { IndexedEvent } from "../src/types.js";

const S = "0x00000000000000000000000000000000000000aa";
const M = "0x00000000000000000000000000000000000000bb";

let n = 0;
const ev = (event: string, args: Record<string, string>, txHash: string) =>
  ({ contract: "reservePool", event, args, txHash, blockNumber: ++n, logIndex: 0, blockTime: 1_000 + n }) as IndexedEvent;

// The pool emits IssuanceFeeCharged before its Issued, in the same transaction.
const events = [
  ev("Deposited", { sarraf: S, amount: "5000000" }, "0x1"),
  ev("IssuanceFeeCharged", { sarraf: S, to: M, amount: "1000000", fee: "1000" }, "0x2"),
  ev("Issued", { sarraf: S, to: M, amount: "1000000" }, "0x2"),
  ev("Issued", { sarraf: S, to: M, amount: "7" }, "0x3"),
];

describe("issuance fee events", () => {
  it("is not backing, everywhere backing is derived", () => {
    expect(d.sarrafBacking(events, S)).toEqual({ backing: 4_999_000n, outstanding: 1_000_007n });
    expect(d.backingCheckpoints(events, S).at(-1)!.balance).toBe(4_999_000n);
    expect(d.totalDeposits(events)).toBe(4_999_000n);
    expect(d.networkStats(events).totalBacking).toBe("4999000");
    expect(d.networkStats(events).totalFees).toBe("0"); // the fund's fees only
  });

  it("shows on the issue it paid for, and is summed for the desk and ops", () => {
    const a = sarrafActivity(events, S);
    const fees = a.history.filter((r) => r.kind === "issue").map((r) => r.fee);
    expect(fees).toEqual([undefined, "1000"]); // newest first
    expect(a.totals.issuanceFees).toBe("1000");
    expect(opsFromEvents(events, 2_000).issuanceFeesCollected).toBe("1000");
  });
});
