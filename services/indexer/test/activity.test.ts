import { describe, expect, it } from "vitest";
import { holderActivity, sarrafActivity } from "../src/activity.js";
import { sarrafSupply } from "../src/derive.js";
import type { IndexedEvent } from "../src/types.js";
import { demoLoopEvents, MEMBER_A, MEMBER_B, SARRAF, SARRAF_2 } from "./fixtures.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const TRANCHE = BigInt(SARRAF).toString(10);
let n = 1000;
const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>): IndexedEvent => {
  const i = n++;
  return { contract, event, blockNumber: i, blockTime: i * 10, logIndex: 0, txHash: `0x${i.toString(16).padStart(64, "0")}`, args };
};

/** After the demo loop, A pays 100e6 back to the desk at the counter and the desk redeems it. */
function deskRedeemEvents(): IndexedEvent[] {
  return [
    ...demoLoopEvents(),
    ev("iouToken", "TransferSingle", { operator: MEMBER_A, from: MEMBER_A, to: SARRAF, id: TRANCHE, value: "100000000" }),
    ev("reservePool", "Redeemed", { sarraf: SARRAF, holder: SARRAF, amount: "100000000", fee: "900000" }),
    ev("iouToken", "TransferSingle", { operator: SARRAF, from: SARRAF, to: ZERO, id: TRANCHE, value: "100000000" }),
  ];
}

describe("sarrafActivity", () => {
  it("lists deposit/sent/redeem newest first, with fee on redeems", () => {
    const a = sarrafActivity(demoLoopEvents(), SARRAF);
    expect(a.history.map((h) => h.kind)).toEqual(["redeem", "sent", "deposit"]);
    expect(a.history[0]).toMatchObject({ counterparty: MEMBER_B, amount: "400000000", fee: "3600000" });
    expect(a.history[1]).toMatchObject({ counterparty: MEMBER_A, amount: "1000000000" });
    expect(a.history[2].fee).toBeUndefined();
  });

  it("held + per-customer circulation sum to the supply", () => {
    const events = demoLoopEvents();
    const a = sarrafActivity(events, SARRAF);
    expect(a.circulation).toEqual([{ holder: MEMBER_A, balance: "600000000", member: true }]);
    const total = a.circulation.reduce((s, h) => s + BigInt(h.balance), BigInt(a.held));
    expect(total).toBe(sarrafSupply(events, SARRAF));
  });

  it("returned hawala stays with the sarraf; redeeming it drops the supply", () => {
    const events = deskRedeemEvents();
    const a = sarrafActivity(events, SARRAF);
    expect(a.history[0]).toMatchObject({ kind: "redeem", counterparty: SARRAF, amount: "100000000", fee: "900000" });
    expect(a.history[1]).toMatchObject({ kind: "returned", counterparty: MEMBER_A, amount: "100000000" });
    expect(sarrafSupply(events, SARRAF)).toBe(999_500_000_000n);
    expect(a.held).toBe("999000000000");
    expect(a.circulation).toEqual([{ holder: MEMBER_A, balance: "500000000", member: true }]);
  });

  it("totals fees and splits them 50/50", () => {
    const a = sarrafActivity(deskRedeemEvents(), SARRAF);
    expect(a.totals).toEqual({
      sent: "1000000000",
      returned: "100000000",
      redeemed: "500000000",
      fees: "4500000",
      feeSplit: { maintenance: "2250000", overseeing: "2250000" },
      redemptionCount: 2,
    });
  });

  it("other sarrafs see nothing of this tranche", () => {
    const a = sarrafActivity(deskRedeemEvents(), SARRAF_2);
    expect(a.history).toEqual([]);
    expect(a.circulation).toEqual([]);
    expect(a.totals.fees).toBe("0");
  });

  it("honours the history limit and is case-insensitive", () => {
    const a = sarrafActivity(demoLoopEvents(), SARRAF.toUpperCase().replace("0X", "0x"), 1);
    expect(a.history).toHaveLength(1);
    expect(a.sarraf).toBe(SARRAF);
  });
});

describe("holderActivity", () => {
  it("lists a holder's transfers newest first; a cash-in comes from the sarraf", () => {
    const rows = holderActivity(deskRedeemEvents(), MEMBER_A);
    expect(rows[0]).toMatchObject({ direction: "out", counterparty: SARRAF.toLowerCase(), amount: "100000000" });
    expect(rows.at(-1)).toMatchObject({ direction: "in", counterparty: SARRAF.toLowerCase() });
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].blockNumber).toBeGreaterThanOrEqual(rows[i].blockNumber);
  });

  it("is case-insensitive, honours the limit, and is empty for strangers", () => {
    expect(holderActivity(deskRedeemEvents(), MEMBER_A.toUpperCase().replace("0X", "0x"), 1)).toHaveLength(1);
    expect(holderActivity(deskRedeemEvents(), "0x00000000000000000000000000000000000000aa")).toEqual([]);
  });
});
