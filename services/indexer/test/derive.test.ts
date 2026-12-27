import { describe, it, expect } from "vitest";
import * as d from "../src/derive.js";
import {
  demoLoopEvents,
  SARRAF,
  SARRAF_2,
  MEMBER_A,
  MEMBER_B,
} from "./fixtures.js";
import type { Checkpoint } from "../src/types.js";

describe("tranche identity", () => {
  it("round-trips sarraf ⇄ tranche id (uint160 rule)", () => {
    const id = d.trancheIdOf(SARRAF);
    expect(d.sarrafOfTranche(id)).toBe(SARRAF.toLowerCase());
  });
});

describe("tranche supply (== USDT held)", () => {
  it("nets deposit − redeem; handing out changes nothing", () => {
    const events = demoLoopEvents();
    // 1,000,000e6 deposited − 400e6 redeemed
    expect(d.sarrafSupply(events, SARRAF)).toBe(999_600_000_000n);
    // 1,000e6 sent to A
    expect(d.heldBySarraf(events, SARRAF)).toBe(999_000_000_000n);
  });

  it("is zero for an unrelated sarraf", () => {
    expect(d.sarrafSupply(demoLoopEvents(), SARRAF_2)).toBe(0n);
  });
});

describe("fee split accounting", () => {
  it("mirrors InsuranceFund.recordFee: maintenance = fee/2 (down), overseeing = rest", () => {
    const s = d.splitFee(3_600_000n);
    expect(s.maintenance).toBe(1_800_000n);
    expect(s.overseeing).toBe(1_800_000n);
    expect(s.maintenance + s.overseeing).toBe(3_600_000n);
  });

  it("odd fee rounds the extra unit to overseeing", () => {
    const s = d.splitFee(7n);
    expect(s.maintenance).toBe(3n);
    expect(s.overseeing).toBe(4n);
  });

  it("redeemFee is 90bps rounding down", () => {
    expect(d.redeemFee(400_000_000n)).toBe(3_600_000n); // the demo-loop number
    expect(d.redeemFee(199n)).toBe(1n); // 199*90/10000 = 1.79 → 1
  });
});

describe("sarraf P&L (act-2 yardstick)", () => {
  it("attributes fees, redemption volume and spread to the sarraf", () => {
    const pnl = d.sarrafPnl(demoLoopEvents(), SARRAF);
    expect(pnl.depositVolume).toBe("1000000000000");
    expect(pnl.sentVolume).toBe("1000000000");
    expect(pnl.returnedVolume).toBe("0");
    expect(pnl.redemptionVolume).toBe("400000000");
    expect(pnl.feesGenerated).toBe("3600000"); // 3.60 mUSDT
    expect(pnl.feeSplit).toEqual({ maintenance: "1800000", overseeing: "1800000" });
    expect(pnl.spreadBps).toBe(90); // effective 0.9%
    expect(pnl.redemptionCount).toBe(1);
  });

  it("is empty for an unrelated sarraf", () => {
    const pnl = d.sarrafPnl(demoLoopEvents(), SARRAF_2);
    expect(pnl.feesGenerated).toBe("0");
    expect(pnl.spreadBps).toBe(0);
  });
});

describe("members and balances", () => {
  it("resolves membership and sponsor from registry events", () => {
    const events = demoLoopEvents();
    expect(d.membersOf(events, SARRAF).sort()).toEqual([MEMBER_A, MEMBER_B].sort());
    expect(d.sponsorOf(events, MEMBER_A)).toBe(SARRAF);
  });

  it("nets IOU balances from TransferSingle logs", () => {
    const events = demoLoopEvents();
    const tranche = d.trancheIdOf(SARRAF);
    // A: +1000 issued − 400 sent = 600
    expect(d.memberBalance(events, MEMBER_A, tranche)).toBe(600_000_000n);
    // B: +400 received − 400 redeemed = 0
    expect(d.memberBalance(events, MEMBER_B, tranche)).toBe(0n);
  });

  it("rehoming moves the member to the new sarraf", () => {
    const events = demoLoopEvents();
    events.push({
      contract: "memberRegistry",
      event: "MemberRehomed",
      blockNumber: 999,
      blockTime: 99_999,
      logIndex: 0,
      txHash: "0xrehome",
      args: { member: MEMBER_A, fromSarraf: SARRAF, toSarraf: SARRAF_2 },
    });
    expect(d.sponsorOf(events, MEMBER_A)).toBe(SARRAF_2);
    expect(d.membersOf(events, SARRAF)).not.toContain(MEMBER_A);
    expect(d.membersOf(events, SARRAF_2)).toContain(MEMBER_A);
  });

  it("a member that leaves has no sponsor until a sarraf adds it again", () => {
    const events = demoLoopEvents();
    events.push({
      contract: "memberRegistry",
      event: "MemberLeft",
      blockNumber: 999,
      blockTime: 99_999,
      logIndex: 0,
      txHash: "0xleave",
      args: { member: MEMBER_A, sarraf: SARRAF, nextSarraf: SARRAF_2 },
    });
    expect(d.sponsorOf(events, MEMBER_A)).toBeUndefined();
    expect(d.membersOf(events, SARRAF)).not.toContain(MEMBER_A);
    expect(d.allMembers(events)).not.toContain(MEMBER_A);
    events.push({
      contract: "memberRegistry",
      event: "MemberAdded",
      blockNumber: 1000,
      blockTime: 100_000,
      logIndex: 0,
      txHash: "0xrejoin",
      args: { member: MEMBER_A, sarraf: SARRAF_2 },
    });
    expect(d.sponsorOf(events, MEMBER_A)).toBe(SARRAF_2);
    expect(d.membersOf(events, SARRAF_2)).toContain(MEMBER_A);
  });
});

describe("certification floor + TWAB hysteresis bands", () => {
  const changed = (floor: bigint, newcomersAt: number, certifiedAt: number, blockTime: number) => ({
    contract: "sarrafRegistry" as const,
    event: "FloorChanged",
    blockNumber: 1,
    blockTime,
    logIndex: 0,
    txHash: "0xf",
    args: { floor: floor.toString(), newcomersAt: String(newcomersAt), certifiedAt: String(certifiedAt) },
  });
  const DAY = 86_400;

  it("the floor is fixed: deposits never move it", () => {
    expect(d.certificationFloors(demoLoopEvents(), 0)).toEqual({ entry: d.DEFAULT_FLOOR, certified: d.DEFAULT_FLOOR });
  });

  it("a rise reaches newcomers after 30 days and certified sarrafs after 60", () => {
    const events = [changed(20_000_000_000n, 30 * DAY, 60 * DAY, 0)];
    expect(d.certificationFloors(events, 30 * DAY - 1)).toMatchObject({ entry: d.DEFAULT_FLOOR, certified: d.DEFAULT_FLOOR });
    expect(d.certificationFloors(events, 30 * DAY)).toMatchObject({ entry: 20_000_000_000n, certified: d.DEFAULT_FLOOR });
    expect(d.certificationFloors(events, 30 * DAY).pending).toEqual({ floor: 20_000_000_000n, newcomersAt: 30 * DAY, certifiedAt: 60 * DAY });
    expect(d.certificationFloors(events, 60 * DAY)).toEqual({ entry: 20_000_000_000n, certified: 20_000_000_000n });
  });

  it("a lowering applies at once and drops an announced rise; a later rise starts from the one before", () => {
    const rise = changed(20_000_000_000n, 30 * DAY, 60 * DAY, 0);
    const cancelled = [rise, changed(2_000_000_000n, DAY, DAY, DAY)];
    expect(d.certificationFloors(cancelled, 90 * DAY)).toEqual({ entry: 2_000_000_000n, certified: 2_000_000_000n, pending: undefined });
    const twice = [rise, changed(30_000_000_000n, 100 * DAY, 130 * DAY, 70 * DAY)];
    expect(d.certificationFloors(twice, 80 * DAY)).toMatchObject({ entry: 20_000_000_000n, certified: 20_000_000_000n });
  });

  it("constant balance held across the window yields exactly that balance (TWAB)", () => {
    const cps: Checkpoint[] = [{ timestamp: 0, balance: 1_000_000n }];
    // now well past a full window with a single constant checkpoint
    expect(d.twab(cps, 30 * 24 * 3600)).toBe(1_000_000n);
  });

  it("classifies the 100/90 hysteresis bands", () => {
    const floor = 1_000_000n;
    expect(d.certBand(1_000_000n, floor)).toBe("certified"); // == floor
    expect(d.certBand(1_200_000n, floor)).toBe("certified");
    expect(d.certBand(950_000n, floor)).toBe("at-risk"); // between 90% and 100%
    expect(d.certBand(900_000n, floor)).toBe("at-risk"); // == exit edge
    expect(d.certBand(899_999n, floor)).toBe("below-floor");
    expect(d.exitFloor(floor)).toBe(900_000n);
  });

  it("tracks on-chain cert status from Certified/Decertified", () => {
    const events = demoLoopEvents();
    expect(d.certStatus(events, SARRAF)).toBe(true);
    events.push({
      contract: "sarrafRegistry",
      event: "Decertified",
      blockNumber: 999,
      blockTime: 0,
      logIndex: 0,
      txHash: "0xd",
      args: { sarraf: SARRAF },
    });
    expect(d.certStatus(events, SARRAF)).toBe(false);
  });
});

describe("network stats", () => {
  it("aggregates totals, fees and the sarraf/member counts", () => {
    const s = d.networkStats(demoLoopEvents(), 0);
    expect(s.totalSupply).toBe("999600000000");
    expect(s.totalFees).toBe("3600000");
    expect(s.sarrafCount).toBe(1);
    expect(s.memberCount).toBe(2);
  });
});
