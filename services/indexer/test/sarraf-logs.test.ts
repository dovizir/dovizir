// The log sorted by sarraf gives the same answers as the whole log, sarraf by
// sarraf; and a thousand sarrafs cost one reading, not a thousand.
import { describe, expect, it } from "vitest";
import { eventsWithoutPayments, openDb, upsertEvents } from "../src/db.js";
import * as d from "../src/derive.js";
import { businessRules } from "../src/maintainer-decisions.js";
import { suspiciousInput } from "../src/maintainer-suspicious.js";
import { opsFromEvents } from "../src/ops.js";
import { belowMinimum, sarrafLogs } from "../src/sarraf-logs.js";
import { sarrafView, snapshot } from "../src/store.js";
import type { IndexedEvent } from "../src/types.js";

const T = 1_800_000_000;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "a")}`;
const mixed = (a: string) => `0x${a.slice(2).toUpperCase()}`;

/** A repeatable random log: a few sarrafs and members, every event these derivations read. */
function randomLog(seed: number, n = 400): IndexedEvent[] {
  let x = seed * 2_654_435_761;
  const rnd = (k: number) => ((x = (Math.imul(x ^ (x >>> 15), 2_246_822_519) + 0x9e3779b9) >>> 0), x % k);
  const s = () => (rnd(3) ? addr(rnd(6)) : mixed(addr(rnd(6))));
  const m = () => addr(100 + rnd(12));
  const some = () => String(rnd(4) ? rnd(900) * 1_000_000 : rnd(1_500_000));
  let time = T - n * 4_000;
  const make: (() => [IndexedEvent["contract"], string, Record<string, string>])[] = [
    () => ["reservePool", "Deposited", { sarraf: s(), amount: some() }],
    () => ["reservePool", "IssuanceFeeCharged", { sarraf: s(), amount: some(), fee: String(rnd(9_000)) }],
    () => ["reservePool", "Redeemed", { sarraf: s(), holder: m(), amount: some(), fee: String(rnd(9_000)) }],
    () => ["reservePool", "Migrated", { fromSarraf: s(), toSarraf: s(), amount: some() }],
    () => ["sarrafRegistry", "BusinessApproved", { sarraf: s(), at: String(time) }],
    () => ["sarrafRegistry", "BusinessApprovalWithdrawn", { sarraf: s(), from: String(time + rnd(900_000)), reason: "r" }],
    () => ["sarrafRegistry", "Certified", { sarraf: s() }],
    () => ["sarrafRegistry", "Decertified", { sarraf: s() }],
    () => ["sarrafRegistry", "SuspensionAnnounced", { sarraf: s(), from: String(time + rnd(900_000)), reason: "r" }],
    () => ["sarrafRegistry", "SuspensionLifted", { sarraf: s() }],
    () => ["sarrafRegistry", "FloorChanged", { floor: String(100_000_000 * (1 + rnd(9))), newcomersAt: String(time), certifiedAt: String(time + rnd(2) * 500_000) }],
    () => ["memberRegistry", "MemberAdded", { member: m(), sarraf: s() }],
    () => ["memberRegistry", "MemberRehomed", { member: m(), fromSarraf: s(), toSarraf: s() }],
    () => ["memberRegistry", "MemberLeft", { member: m(), sarraf: s() }],
    () => ["memberRegistry", "MemberRemoved", { member: m(), sarraf: s() }],
    () => {
      const who = [addr(rnd(6)), m(), `0x${"0".repeat(40)}`];
      return ["iouToken", "TransferSingle", { operator: m(), from: who[rnd(3)], to: who[rnd(3)], id: d.trancheIdOf(addr(rnd(6))), value: some() }];
    },
    () => ["entryPoint", "UserOperationEvent", { sender: rnd(2) ? m() : addr(rnd(6)), actualGasCost: String(rnd(1e9)), success: String(rnd(5) > 0) }],
  ];
  return Array.from({ length: n }, (_, i) => {
    time += rnd(8_000);
    const [contract, event, args] = make[rnd(make.length)]();
    return { contract, event, args, blockNumber: 10 + i, blockTime: time, logIndex: 0, txHash: `0x${i.toString(16).padStart(64, "0")}` };
  });
}

const seeds = Array.from({ length: 60 }, (_, i) => i + 1);

describe("sorted by sarraf", () => {
  it.each(seeds)("the same answers as the whole log (random log %i)", (seed) => {
    const events = randomLog(seed);
    const now = T - 20_000 + seed * 1_000;
    const logs = sarrafLogs(events);
    const clock = d.chainNow(events, now);
    expect(logs.known).toEqual(d.knownSarrafs(events));
    for (const s of [0, 1, 2, 3, 4, 5, 6].map(addr)) {
      const { registry, pool, transfers } = logs.of(s);
      expect(d.supplyCheckpoints(pool, s)).toEqual(d.supplyCheckpoints(events, s));
      expect(d.sarrafSupply(pool, s)).toBe(d.sarrafSupply(events, s));
      expect(d.heldBySarraf(transfers, s)).toBe(d.heldBySarraf(events, s));
      expect(d.certStatus(registry, s, clock)).toBe(d.certStatus(events, s, now));
      expect(d.everCertified(registry, s)).toBe(d.everCertified(events, s));
      expect(d.approvalOf(registry, s, clock)).toEqual(d.approvalOf(events, s, clock));
      expect(d.suspensionOf(registry, s)).toEqual(d.suspensionOf(events, s));
      expect(logs.members(s)).toEqual(d.membersOf(events, s));
      const v = sarrafView(events, s, now);
      expect(v.pnl).toEqual(d.sarrafPnl(events, s));
      expect([v.supply, v.twab]).toEqual([d.sarrafSupply(events, s).toString(), d.twab(d.supplyCheckpoints(events, s), clock).toString()]);
    }
    for (let m = 100; m < 112; m++) expect(logs.sponsor(addr(m))).toBe(d.sponsorOf(events, addr(m)));
    expect([...suspiciousInput(events, [], now).backing]).toEqual(d.knownSarrafs(events).map((s) => [s, d.sarrafSupply(events, s)]));
    const ops = opsFromEvents(events, now).protocol;
    expect(ops.tvl).toBe(d.knownSarrafs(events).reduce((n, s) => n + d.sarrafSupply(events, s), 0n).toString());
    for (const r of ops.sarrafs) expect([r.supply, r.twab]).toEqual([d.sarrafSupply(events, r.sarraf).toString(), d.twab(d.supplyCheckpoints(events, r.sarraf), now).toString()]);
  });

  it("the snapshot is every known sarraf's own view", () => {
    const db = openDb(":memory:");
    const events = randomLog(7);
    upsertEvents(db, events);
    expect(snapshot(db, T).sarrafs).toEqual(d.knownSarrafs(events).map((s) => sarrafView(events, s, T)));
  });
});

describe("a great many sarrafs", () => {
  const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>, i: number): IndexedEvent => ({
    contract, event, args, blockNumber: i, blockTime: T - 100, logIndex: 0, txHash: `0x${i.toString(16).padStart(64, "0")}`,
  });

  it("each event is read a fixed number of times, however many sarrafs there are", () => {
    const readsPerEvent = (n: number) => {
      let reads = 0;
      const events = Array.from({ length: n }, (_, i) => {
        const e = ev("reservePool", "Deposited", { sarraf: addr(1_000 + i), amount: "6000000000" }, i);
        return Object.defineProperty({ ...e }, "contract", { get: () => (reads++, "reservePool") }) as IndexedEvent;
      });
      expect(businessRules(events, T, new Set())[0].wanted).toHaveLength(n);
      suspiciousInput(events, [], T);
      opsFromEvents(events, T);
      return reads / n;
    };
    expect(readsPerEvent(800)).toBeCloseTo(readsPerEvent(100), 5);
  });

  it("below 1 USDT, and unknown to the registry, is too small for a rule", () => {
    const s = addr(1);
    const small = (events: IndexedEvent[]) => belowMinimum(sarrafLogs(events).of(s), s);
    const put = (amount: string, i = 1) => ev("reservePool", "Deposited", { sarraf: s, amount }, i);
    const took = ev("reservePool", "Redeemed", { sarraf: s, holder: s, amount: "1000000", fee: "0" }, 3);
    expect(small([put("999999")])).toBe(true);
    expect(small([put("1000000")])).toBe(false);
    expect(small([put("500000"), put("500000", 2)])).toBe(false);
    expect(small([put("1000000"), took])).toBe(false); // it had the money once
    expect(small([put("2"), ev("sarrafRegistry", "BusinessApproved", { sarraf: s, at: "1" }, 2)])).toBe(false);
  });
});

it("what payments leave in the log, sealed ones included, is not read for the rules", () => {
  const db = openDb(":memory:");
  const at = (i: number, contract: IndexedEvent["contract"], event: string): IndexedEvent =>
    ({ contract, event, blockNumber: i, blockTime: T + i, logIndex: 0, txHash: `0x${i}`, args: {} });
  upsertEvents(db, [
    at(1, "iouToken", "TransferSingle"), at(2, "sealedPay", "Paid"), at(3, "sealedPay", "Delivered"), at(4, "sealedPay", "Returned"),
    at(5, "paymaster", "Sponsored"), at(6, "sarrafRegistry", "Certified"), at(7, "paymaster", "Sponsored"),
  ]);
  expect(eventsWithoutPayments(db).map((e) => e.blockNumber)).toEqual([6]);
  expect(eventsWithoutPayments(db, T + 5).map((e) => e.blockNumber)).toEqual([6, 7]);
});
