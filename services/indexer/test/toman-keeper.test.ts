// The toman keeper against a fake chain: it draws judges as soon as the
// committed block exists (never before), settles what is due by the chain's
// clock, pays out confirmed parts held back only by a dispute, stops watching
// closed parts, backs off after a revert, and resumes from its cursor.
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { keeperStore, keeperTick, type KeeperChain, type PartState } from "../src/toman-escrow-chain.js";

type P = { state: PartState; drawBlock: bigint; due: number };

function fake() {
  const c = {
    head: { number: 100n, timestamp: 1_000 },
    events: [] as { block: bigint; dealId: bigint; partId: number | null; parts?: number }[],
    parts: new Map<string, P>(),
    deals: new Map<string, { open: number; confirmed: number }>(),
    sent: [] as string[],
    failNext: false,
    scanned: [] as [bigint, bigint][],
  };
  const chain: KeeperChain = {
    head: async () => c.head,
    touched: async (from, to) => {
      c.scanned.push([from, to]);
      return c.events.filter((e) => e.block >= from && e.block <= to);
    },
    partCount: async (id) => [...c.parts.keys()].filter((k) => k.startsWith(`${id}/`)).length,
    part: async (id, p) => ({ ...c.parts.get(`${id}/${p}`)!, judge1: "0x0000000000000000000000000000000000000000" }),
    deal: async (id) => c.deals.get(String(id)) ?? { open: 1, confirmed: 0 },
    send: async (fn, args) => {
      if (c.failNext) {
        c.failNext = false;
        throw new Error("execution reverted: Toman: not due");
      }
      c.sent.push(`${fn}(${args.join(",")})`);
    },
  };
  return { c, chain };
}

describe("toman keeper", () => {
  it("draws, settles, pays out and stops watching", async () => {
    const db = openDb(":memory:");
    const store = keeperStore(db);
    const { c, chain } = fake();
    const moved: bigint[] = [];
    const k = { chain, store, startBlock: 50n, pageSize: 20n, onMoved: (d: bigint) => moved.push(d) };
    // Deal 1 (two parts) opened at block 60; part 1 disputed at block 99, judges from block 100.
    c.events.push({ block: 60n, dealId: 1n, partId: null, parts: 2 }, { block: 99n, dealId: 1n, partId: 1 });
    c.parts.set("1/0", { state: "confirmed", drawBlock: 0n, due: 0 });
    c.parts.set("1/1", { state: "disputed", drawBlock: 100n, due: 1_000 + 86_400 * 4 });
    c.deals.set("1", { open: 0, confirmed: 1 });
    // Deal 2: a shop sale nobody marked sent, its 15 minutes over at t = 900.
    c.events.push({ block: 70n, dealId: 2n, partId: null, parts: 1 });
    c.parts.set("2/0", { state: "waiting", drawBlock: 0n, due: 900 });

    // Head = the committed block itself: its hash does not exist yet, no draw.
    let r = await keeperTick(k);
    expect(c.scanned).toEqual([[50n, 69n], [70n, 89n], [90n, 100n]]);
    expect(r.sent).toEqual(["payOut 1/0", "settle 2/0"]);
    expect(c.sent).toEqual(["payOut(1)", "settle(2,0)"]);
    expect(moved).toEqual([1n, 2n]);

    // One block later: draw at once.
    c.head = { number: 101n, timestamp: 1_002 };
    c.parts.set("1/0", { state: "closed", drawBlock: 0n, due: 0 });
    c.parts.set("2/0", { state: "closed", drawBlock: 0n, due: 0 });
    c.deals.set("1", { open: 0, confirmed: 0 });
    r = await keeperTick(k);
    expect(r.sent).toEqual(["drawJudges 1/1"]);
    expect(c.scanned.at(-1)).toEqual([101n, 101n]);
    expect(store.watched().map((w) => `${w.dealId}/${w.partId}`)).toEqual(["1/1"]);

    // Drawn; a revert (someone was first) backs off a minute by the chain's clock.
    c.parts.set("1/1", { state: "disputed", drawBlock: 0n, due: 1_100 });
    c.head = { number: 102n, timestamp: 1_100 };
    c.failNext = true;
    r = await keeperTick(k);
    expect(r.sent).toEqual([]);
    c.head = { number: 103n, timestamp: 1_130 };
    expect((await keeperTick(k)).sent).toEqual([]);
    c.head = { number: 104n, timestamp: 1_161 };
    expect((await keeperTick(k)).sent).toEqual(["settle 1/1"]);
  });

  it("does nothing early, and nothing without events", async () => {
    const db = openDb(":memory:");
    const { c, chain } = fake();
    c.events.push({ block: 10n, dealId: 5n, partId: null, parts: 1 });
    c.parts.set("5/0", { state: "sent", drawBlock: 0n, due: 1_000 + 3 * 86_400 });
    const k = { chain, store: keeperStore(db), startBlock: 0n };
    const r = await keeperTick(k);
    expect(r.sent).toEqual([]);
    expect(c.sent).toEqual([]);
    // A second before the 3 days end: still nothing. A pause moves the escrow's own time, and the keeper follows it.
    c.head = { number: 101n, timestamp: 1_000 + 3 * 86_400 - 1 };
    expect((await keeperTick(k)).sent).toEqual([]);
    c.parts.set("5/0", { state: "sent", drawBlock: 0n, due: 1_000 + 3 * 86_400 + 7_200 });
    c.head = { number: 102n, timestamp: 1_000 + 3 * 86_400 + 60 };
    expect((await keeperTick(k)).sent).toEqual([]);
    // The time is over: settle, and the escrow releases (or opens a dispute).
    c.head = { number: 103n, timestamp: 1_000 + 3 * 86_400 + 7_200 };
    expect((await keeperTick(k)).sent).toEqual(["settle 5/0"]);
  });
});

describe("toman keeper, bounded", () => {
  it("settles a Waiting part only for deals it knows, and sends at most maxSends a pass", async () => {
    const db = openDb(":memory:");
    const store = keeperStore(db);
    const { c, chain } = fake();
    // A stranger's deal of 12 one-unit parts nobody marked sent, and our sale (deal 9).
    c.events.push({ block: 10n, dealId: 8n, partId: null, parts: 12 }, { block: 11n, dealId: 9n, partId: null, parts: 1 });
    for (let i = 0; i < 12; i++) c.parts.set(`8/${i}`, { state: "waiting", drawBlock: 0n, due: 900 });
    c.parts.set("9/0", { state: "waiting", drawBlock: 0n, due: 900 });
    const k = { chain, store, startBlock: 0n, known: (d: bigint) => d === 9n, maxSends: 2 };
    expect((await keeperTick(k)).sent).toEqual(["settle 9/0"]);
    // A dispute or a sent part needs a representative's markSent: those are acted on for any deal, within the cap.
    for (let i = 0; i < 3; i++) c.parts.set(`8/${i}`, { state: "sent", drawBlock: 0n, due: 900 });
    c.head = { number: 101n, timestamp: 1_100 };
    expect((await keeperTick(k)).sent).toEqual(["settle 8/0", "settle 8/1"]);
  });
});
