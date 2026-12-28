import { describe, expect, it } from "vitest";
import * as d from "../src/derive.js";
import { sarrafActivity } from "../src/activity.js";
import { opsFromEvents } from "../src/ops.js";
import type { IndexedEvent } from "../src/types.js";

const S = "0x00000000000000000000000000000000000000aa";

let n = 0;
const ev = (event: string, args: Record<string, string>, txHash: string) =>
  ({ contract: "reservePool", event, args, txHash, blockNumber: ++n, logIndex: 0, blockTime: 1_000 + n }) as IndexedEvent;

// The pool emits IssuanceFeeCharged before its Deposited, in the same transaction.
// Deposited carries the gross USDT paid in; amount - fee was minted.
const events = [
  ev("Deposited", { sarraf: S, amount: "5000000" }, "0x1"),
  ev("IssuanceFeeCharged", { sarraf: S, amount: "1000000", fee: "1000" }, "0x2"),
  ev("Deposited", { sarraf: S, amount: "1000000" }, "0x2"),
];

describe("issuance fee events", () => {
  it("is neither backing nor hawala, everywhere supply is derived", () => {
    expect(d.sarrafSupply(events, S)).toBe(5_999_000n);
    expect(d.supplyCheckpoints(events, S).at(-1)!.balance).toBe(5_999_000n);
    expect(d.totalDeposits(events)).toBe(5_999_000n);
    expect(d.networkStats(events, 0).totalSupply).toBe("5999000");
    expect(d.networkStats(events, 0).totalFees).toBe("0"); // the fund's fees only
  });

  it("shows on the deposit it was taken from, and is summed for the desk and ops", () => {
    const a = sarrafActivity(events, S);
    const fees = a.history.filter((r) => r.kind === "deposit").map((r) => r.fee);
    expect(fees).toEqual(["1000", undefined]); // newest first
    expect(a.totals.issuanceFees).toBe("1000");
    expect(opsFromEvents(events, 2_000).issuanceFeesCollected).toBe("1000");
  });
});
