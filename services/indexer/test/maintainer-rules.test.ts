import { GAS_LOOKBACK_S } from "../src/maintainer.js";
import { GAS_WINDOW_S } from "../src/maintainer-rules.js";
import { describe, expect, it } from "vitest";
import { findSuspicious, judgeRefusals, newAccounts, redeemBurst, sponsoredGas, SUSPICIOUS_LOOKBACK_S } from "../src/maintainer-rules.js";
import type { IndexedEvent } from "../src/types.js";
import { MEMBER_A, MEMBER_B, SARRAF, SARRAF_2 } from "./fixtures.js";

const NOW = 1_800_000_000;
const HOUR = 3_600;
const DAY = 86_400;
const ZERO = `0x${"0".repeat(40)}`;
const usdt = (n: number) => BigInt(Math.round(n * 1e6));
const celo = (n: number) => (BigInt(Math.round(n * 1000)) * 10n ** 15n).toString();
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

let seq = 0;
const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>, at: number): IndexedEvent =>
  ({ contract, event, args, blockTime: at, blockNumber: ++seq, logIndex: 0, txHash: `0x${seq}` });
const redeem = (amount: bigint, at = NOW - 60, holder = MEMBER_A, sarraf = SARRAF) =>
  ev("reservePool", "Redeemed", { sarraf, holder, amount: amount.toString(), fee: "0" }, at);
const added = (n: number, at: number, from = 1, sarraf = SARRAF) =>
  Array.from({ length: n }, (_, i) => ev("memberRegistry", "MemberAdded", { member: addr(from + i), sarraf }, at));
const gas = (wei: string, at = NOW - 60, sarraf = SARRAF) => ev("paymaster", "Sponsored", { sender: MEMBER_A, sarraf, actualGasCost: wei }, at);

describe("redeem burst", () => {
  const backing = (left: number) => new Map([[SARRAF, usdt(left)]]);

  it("needs 5,000 USDT: one unit less is quiet even when it empties the sarraf", () => {
    expect(redeemBurst([redeem(usdt(5_000) - 1n)], backing(0), NOW)).toEqual([]);
    expect(redeemBurst([redeem(usdt(5_000))], backing(0), NOW)).toHaveLength(1);
  });
  it("needs 30% of what was there before", () => {
    expect(redeemBurst([redeem(usdt(30_000))], backing(70_000), NOW)[0].facts.sharePct).toBe("30");
    expect(redeemBurst([redeem(usdt(29_999))], backing(70_001), NOW)).toEqual([]);
  });
  it("counts one hour only, adds holders up, and keeps sarrafs apart", () => {
    const events = [redeem(usdt(3_000)), redeem(usdt(2_000), NOW, MEMBER_B)];
    expect(redeemBurst(events, backing(1_000), NOW)).toEqual([
      { rule: "redeem-burst", subject: SARRAF, facts: { amount: "5000000000", sharePct: "83", holders: "2", windowS: "3600" } },
    ]);
    expect(redeemBurst([redeem(usdt(3_000)), redeem(usdt(2_000), NOW - HOUR)], backing(0), NOW)).toEqual([]);
    expect(redeemBurst([redeem(usdt(3_000)), redeem(usdt(2_000), NOW - HOUR + 1)], backing(0), NOW)).toHaveLength(1);
    expect(redeemBurst([redeem(usdt(3_000)), redeem(usdt(2_000), NOW, MEMBER_A, SARRAF_2)], backing(0), NOW)).toEqual([]);
  });
  it("still alarms on size when the backing is unknown, and says no share", () => {
    const [f] = redeemBurst([redeem(usdt(5_000))], new Map(), NOW);
    expect(f.facts).not.toHaveProperty("sharePct");
  });
});

describe("new accounts", () => {
  it("needs 50 in a day", () => {
    expect(newAccounts(added(49, NOW - HOUR), NOW)).toEqual([]);
    expect(newAccounts(added(50, NOW - HOUR), NOW)[0]).toMatchObject({ rule: "new-accounts", subject: SARRAF, facts: { accounts: "50" } });
  });
  it("needs five times the desk's own usual day", () => {
    // 300 over the 30 days before = 10 a day, so 50 is exactly five times
    expect(newAccounts([...added(300, NOW - 5 * DAY, 1_000), ...added(50, NOW)], NOW)).toHaveLength(1);
    expect(newAccounts([...added(301, NOW - 5 * DAY, 1_000), ...added(50, NOW)], NOW)).toEqual([]);
  });
  it("counts an account once, a day back, per sarraf", () => {
    expect(newAccounts([...added(30, NOW), ...added(30, NOW - 1)], NOW)).toEqual([]);
    expect(newAccounts([...added(49, NOW), ...added(1, NOW - DAY, 500)], NOW)).toEqual([]);
    expect(newAccounts([...added(49, NOW), ...added(1, NOW - DAY + 1, 500)], NOW)).toHaveLength(1);
    expect(newAccounts([...added(49, NOW), ...added(49, NOW, 500, SARRAF_2)], NOW)).toEqual([]);
  });
});

describe("judge refusals", () => {
  const r = (dealId: number, by: string, refused: string, at = NOW - DAY) => ({ dealId: String(dealId), by, refused, at });

  it("finds a party that refuses in 3 different deals, not 2, and parts of one deal count once", () => {
    const two = [r(1, MEMBER_A, addr(1)), r(2, MEMBER_A, addr(2)), r(2, MEMBER_A, addr(3))];
    expect(judgeRefusals(two, NOW)).toEqual([]);
    expect(judgeRefusals([...two, r(3, MEMBER_A, addr(4))], NOW)).toEqual([
      { rule: "judge-refusals", subject: MEMBER_A, facts: { deals: "3", windowS: String(30 * DAY) } },
    ]);
    expect(judgeRefusals([...two, r(3, MEMBER_A, addr(4), NOW - 30 * DAY)], NOW)).toEqual([]);
    expect(judgeRefusals([...two, r(3, MEMBER_A, addr(4), NOW - 30 * DAY + 1)], NOW)).toHaveLength(1);
  });
  it("finds a judge refused by 5 different accounts, not 4", () => {
    const by = (n: number) => Array.from({ length: n }, (_, i) => r(i, addr(100 + i), SARRAF));
    expect(judgeRefusals([...by(4), r(9, addr(100), SARRAF)], NOW)).toEqual([]);
    expect(judgeRefusals(by(5), NOW)).toEqual([
      { rule: "judge-refused", subject: SARRAF, facts: { refusers: "5", windowS: String(30 * DAY) } },
    ]);
  });
});

describe("sponsored gas", () => {
  it("needs 20 CELO an hour from a sarraf's tank", () => {
    expect(sponsoredGas([gas(celo(19.999))], NOW)).toEqual([]);
    expect(sponsoredGas([gas(celo(12)), gas(celo(8))], NOW)[0]).toMatchObject({ subject: SARRAF, facts: { operations: "2", accounts: "1" } });
    expect(sponsoredGas([gas(celo(12)), gas(celo(8), NOW - HOUR)], NOW)).toEqual([]);
  });
  it("needs 5 CELO an hour from Dovizir's own balance", () => {
    expect(sponsoredGas([gas(celo(4.999), NOW, ZERO)], NOW)).toEqual([]);
    expect(sponsoredGas([gas(celo(5), NOW, ZERO)], NOW)[0].subject).toBeNull();
  });
  it("needs five times the payer's usual hour", () => {
    // 672 CELO over 168 hours = 4 an hour, so 20 is exactly five times
    expect(sponsoredGas([gas(celo(672), NOW - 2 * DAY), gas(celo(20))], NOW)).toHaveLength(1);
    expect(sponsoredGas([gas(celo(672.001), NOW - 2 * DAY), gas(celo(20))], NOW)).toEqual([]);
  });
});

it("an ordinary day of a small sarraf raises nothing; all rules run together", () => {
  const events = [
    ...added(8, NOW - HOUR),
    ...Array.from({ length: 40 }, (_, i) => gas(celo(0.06), NOW - i * 60)),
    redeem(usdt(900)), redeem(usdt(1_500), NOW - 600, MEMBER_B),
  ];
  const backing = new Map([[SARRAF, usdt(2_000)]]);
  expect(findSuspicious({ events, backing, refusals: [{ dealId: "1", by: MEMBER_A, refused: SARRAF_2, at: NOW }], now: NOW })).toEqual([]);
  expect(findSuspicious({ events: [...events, redeem(usdt(5_000))], backing, refusals: [], now: NOW }).map((f) => f.rule)).toEqual(["redeem-burst"]);
  expect(SUSPICIOUS_LOOKBACK_S).toBe(31 * DAY);
});

it("the server gives the rules all the gas events they look at", () => {
  expect(GAS_LOOKBACK_S).toBeGreaterThan(GAS_WINDOW_S);
});
