// The toman keeper against a fake chain: it draws judges as soon as the
// committed block exists (never before), settles what is due by the chain's
// clock, pays out confirmed parts held back only by a dispute, stops watching
// closed parts, backs off after a revert, and resumes from its cursor. Then
// its real chain reads and sends, with only the RPC client faked.
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { KEEPER_RESERVE_GAS, keeperStore, keeperTick, MIN_STRANGER_PART, NotSent, PAYOUT_ROOM, RELAY_GAS, viemKeeperChain, watchDeal, type KeeperChain, type PartState } from "../src/toman-escrow-chain.js";

type P = { state: PartState; drawBlock: bigint; due: number; amount?: bigint };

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
  const strangers = (n: number, x: Partial<P> = {}) => {
    const store = keeperStore(openDb(":memory:"));
    const f = fake();
    for (let d = 1n; d <= n; d++) {
      f.c.events.push({ block: 10n, dealId: d, partId: null, parts: 12 });
      for (let i = 0; i < 12; i++) f.c.parts.set(`${d}/${i}`, { state: "sent", drawBlock: 0n, due: 900, amount: MIN_STRANGER_PART, ...x });
    }
    return { ...f, store, k: { chain: f.chain, store, startBlock: 0n, known: (d: bigint) => d === 99n } };
  };

  it("pays nothing for an unknown deal of dust, whatever state its parts are in", async () => {
    for (const x of [{ state: "sent", due: 900 }, { state: "disputed", drawBlock: 99n, due: 0 }, { state: "undecided", due: 900 }] as Partial<P>[]) {
      const { c, k, store } = strangers(1, { ...x, amount: 1n });
      await keeperTick(k);
      expect(c.sent).toEqual([]);
      expect(store.watched()).toEqual([]);
    }
  });

  it("unknown deals share 20 transactions a day; ours go on", async () => {
    const { c, k } = strangers(5);
    for (let i = 0; i < 30; i++) {
      c.head = { number: c.head.number + 1n, timestamp: c.head.timestamp + 5 };
      await keeperTick(k);
    }
    expect(c.sent).toHaveLength(20);
    c.events.push({ block: c.head.number + 1n, dealId: 99n, partId: null, parts: 1 });
    c.parts.set("99/0", { state: "sent", drawBlock: 0n, due: 900, amount: 1n });
    c.head = { number: c.head.number + 1n, timestamp: c.head.timestamp + 5 };
    expect((await keeperTick(k)).sent).toEqual(["settle 99/0"]);
    // A day later there is a new share.
    c.head = { number: c.head.number + 1n, timestamp: c.head.timestamp + 86_400 };
    expect((await keeperTick(k)).sent).toHaveLength(10);
  });

  it("transactions that are mined and revert count towards the pass, and each one in a row doubles the wait; what was never sent does not", async () => {
    const { c, k, chain } = strangers(40);
    const all = { ...k, known: () => true };
    let tx = 0;
    chain.send = async () => {
      tx++;
      throw new Error("settle reverted");
    };
    await keeperTick(all);
    expect(tx).toBe(10);
    // One part alone: tried after 1, 2, 4, 8 … minutes, so 11 times in its first day, not 1,440.
    const one = strangers(0);
    one.c.events.push({ block: 10n, dealId: 99n, partId: null, parts: 1 });
    one.c.parts.set("99/0", { state: "sent", drawBlock: 0n, due: 900 });
    let n = 0;
    one.chain.send = async () => {
      n++;
      throw new Error("settle reverted");
    };
    for (let t = 0; t < 86_400; t += 60) {
      one.c.head = { number: one.c.head.number + 1n, timestamp: 1_000 + t };
      await keeperTick(one.k);
    }
    expect(n).toBe(11);
    // Refused before it was sent: free, so the pass goes on to the others.
    tx = 0;
    c.head = { number: 200n, timestamp: 1_060 };
    chain.send = async () => {
      tx++;
      throw new NotSent("Toman: not due");
    };
    await keeperTick(all);
    expect(tx).toBe(480);
  });

  const watched = (store: ReturnType<typeof keeperStore>) => store.watched().map((w) => `${w.dealId}/${w.partId}`);

  it("settles a Waiting part only for deals it knows, stops watching the others' once their time is over, and sends at most maxSends a pass", async () => {
    const store = keeperStore(openDb(":memory:"));
    const { c, chain } = fake();
    // A stranger's deal of 12 one-unit parts nobody marked sent, and our sale (deal 9).
    c.events.push({ block: 10n, dealId: 8n, partId: null, parts: 12 }, { block: 11n, dealId: 9n, partId: null, parts: 1 });
    for (let i = 0; i < 12; i++) c.parts.set(`8/${i}`, { state: "waiting", drawBlock: 0n, due: 1_050 });
    c.parts.set("9/0", { state: "waiting", drawBlock: 0n, due: 900 });
    const known = new Set([9n]);
    const k = { chain, store, startBlock: 0n, known: (d: bigint) => known.has(d), maxSends: 2 };
    expect((await keeperTick(k)).sent).toEqual(["settle 9/0"]);
    c.parts.set("9/0", { state: "closed", drawBlock: 0n, due: 0 });
    expect(watched(store)).toHaveLength(13);
    // A sent or disputed part is acted on for any deal, within the cap.
    for (let i = 0; i < 3; i++) c.parts.set(`8/${i}`, { state: "sent", drawBlock: 0n, due: 1_050 });
    c.head = { number: 101n, timestamp: 1_050 };
    expect((await keeperTick(k)).sent).toEqual(["settle 8/0", "settle 8/1"]);
    for (let i = 0; i < 2; i++) c.parts.set(`8/${i}`, { state: "closed", drawBlock: 0n, due: 0 });
    c.head = { number: 102n, timestamp: 1_060 };
    expect((await keeperTick(k)).sent).toEqual(["settle 8/2"]);
    c.parts.set("8/2", { state: "closed", drawBlock: 0n, due: 0 });
    await keeperTick(k);
    expect(watched(store)).toEqual([]);
    // Its app tells us only now: the deal is ours, and what is left of it goes back to its owner.
    known.add(8n);
    watchDeal(store, 8n, 12);
    expect((await keeperTick(k)).sent).toEqual(["settle 8/3", "settle 8/4"]);
  });

  it("whatever fills its list, every part gets its turn: the longest waiting first", async () => {
    const store = keeperStore(openDb(":memory:"));
    const { c, chain } = fake();
    // 600 parts that want nothing (confirmed, waiting for other parts), and ours after them.
    for (let d = 1n; d <= 50n; d++) {
      c.events.push({ block: 10n, dealId: d, partId: null, parts: 12 });
      for (let i = 0; i < 12; i++) c.parts.set(`${d}/${i}`, { state: "confirmed", drawBlock: 0n, due: 0 });
    }
    c.events.push({ block: 11n, dealId: 51n, partId: null, parts: 1 });
    c.parts.set("51/0", { state: "sent", drawBlock: 0n, due: 900 });
    const k = { chain, store, startBlock: 0n };
    expect((await keeperTick(k)).sent).toEqual([]);
    expect((await keeperTick(k)).sent).toEqual(["settle 51/0"]);
  });
});

const ESCROW = "0x00000000000000000000000000000000000000e5" as const;
const ZERO = "0x0000000000000000000000000000000000000000";

/** An RPC client and a wallet over a few parts; `dueAt` and events as the escrow gives them. */
function rpc() {
  const [WAITING, SENT, CONFIRMED, CLOSED] = [0, 1, 2, 5];
  const s = {
    head: { number: 100n, timestamp: 1_000n },
    logs: [] as { event: string; block: bigint; args: Record<string, unknown> }[],
    parts: new Map<string, { state: number; due: bigint }>(),
    sent: [] as string[],
    /** What the escrow says to a relayed answer, and how its transaction ends. */
    refuses: false,
    status: "success",
    gas: [] as unknown[],
    settleGas: [] as unknown[],
    balance: 10n ** 18n,
  };
  const client = {
    getBlock: async () => s.head,
    getLogs: async (q: { event: { name: string }; fromBlock: bigint; toBlock: bigint }) => s.logs.filter((l) => l.event === q.event.name && l.block >= q.fromBlock && l.block <= q.toBlock),
    readContract: async ({ functionName, args: [d, p] }: { functionName: string; args: bigint[] }) => {
      const of = [...s.parts].filter(([k]) => k.startsWith(`${d}/`)).map(([, x]) => x);
      if (functionName === "partCount") return BigInt(of.length);
      if (functionName === "dealOf") return { open: BigInt(of.filter((x) => x.state <= SENT).length), confirmed: BigInt(of.filter((x) => x.state === CONFIRMED).length) };
      const x = s.parts.get(`${d}/${p}`)!;
      return functionName === "dueAt" ? x.due : { state: x.state, drawBlock: 0n, judge1: ZERO };
    },
    estimateContractGas: async () => {
      if (s.refuses) throw new Error("Toman: not due");
      return 100_000n;
    },
    getBalance: async () => s.balance,
    getGasPrice: async () => 2n,
    simulateContract: async (q: { gas: bigint }) => {
      s.gas.push(q.gas);
      if (s.refuses) throw new Error("Toman: not signed");
    },
    waitForTransactionReceipt: async () => ({ status: s.status }),
  };
  const wallet = {
    chain: null,
    account: { address: ZERO },
    writeContract: async (q: { functionName: string; args: bigint[]; gas?: bigint }) => {
      s.sent.push(`${q.functionName}(${q.args.slice(0, 2).join(",")})`);
      if (q.functionName === "disputeBySignature") s.gas.push(q.gas);
      if (q.functionName === "settle") {
        s.settleGas.push(q.gas);
        const x = s.parts.get(`${q.args[0]}/${q.args[1]}`)!;
        Object.assign(x, { state: x.state === SENT ? CONFIRMED : CLOSED, due: 0n });
        const of = [...s.parts].filter(([k]) => k.startsWith(`${q.args[0]}/`)).map(([, y]) => y);
        if (of.every((y) => y.state > SENT)) for (const y of of) y.state = CLOSED;
      }
      return "0x01";
    },
  };
  const open = (d: bigint, parts: { state?: number; due: bigint }[], block: bigint) => {
    s.logs.push({ event: "DealOpened", block, args: { id: d } });
    parts.forEach((x, i) => {
      s.logs.push({ event: "PartAdded", block, args: { id: d, partId: BigInt(i) } });
      s.parts.set(`${d}/${i}`, { state: x.state ?? WAITING, due: x.due });
    });
  };
  return { s, open, SENT, CLOSED, chain: viemKeeperChain(client as never, wallet as never, ESCROW) };
}

describe("toman keeper, its chain", () => {
  it("settles the part a split added as well, so the whole deal is paid", async () => {
    const { s, open, SENT, CLOSED, chain } = rpc();
    const k = { chain, store: keeperStore(openDb(":memory:")), startBlock: 1n };
    open(1n, [{ due: 1_000_000n }], 90n);
    await keeperTick(k);
    // The sarraf splits the part between two representatives; both are marked sent, and nobody answers.
    s.logs.push({ event: "PartAdded", block: 110n, args: { id: 1n, partId: 1n } });
    s.parts.set("1/0", { state: SENT, due: 300_000n });
    s.parts.set("1/1", { state: SENT, due: 300_000n });
    for (const timestamp of [200_000n, 300_000n, 300_030n]) {
      s.head = { number: s.head.number + 50n, timestamp };
      await keeperTick(k);
    }
    expect(s.sent).toEqual(["settle(1,0)", "settle(1,1)"]);
    expect([...s.parts.values()].map((x) => x.state)).toEqual([CLOSED, CLOSED]);
  });

  it("settles our deal in the first pass or two, however many worthless ones came before it", async () => {
    const { s, open, SENT, chain } = rpc();
    const k = { chain, store: keeperStore(openDb(":memory:")), startBlock: 1n, known: (d: bigint) => d === 90n };
    for (let d = 1n; d <= 80n; d++) open(d, Array(12).fill({ due: 900n }), 50n);
    open(90n, [{ state: SENT, due: 900n }], 60n);
    for (let i = 0; i < 2; i++) await keeperTick(k);
    expect(s.sent).toEqual(["settle(90,0)"]);
    expect(k.store.watched().every((w) => w.dealId === 90n)).toBe(true);
  });

  it("a relayed answer gets a fixed amount of gas; one the escrow refuses is never sent", async () => {
    const { s, chain } = rpc();
    await chain.relayNotReceived(1n, 0, 1, "0x01");
    expect(s.gas).toEqual([RELAY_GAS, RELAY_GAS]);
    expect(RELAY_GAS).toBeLessThanOrEqual(250_000n);
    s.refuses = true;
    await expect(chain.relayNotReceived(1n, 0, 1, "0x01")).rejects.toThrow(NotSent);
    expect(s.sent).toEqual(["disputeBySignature(1,0)"]);
    // Sent and reverted: paid for, so it is not the same error.
    Object.assign(s, { refuses: false, status: "reverted" });
    const e = await chain.relayNotReceived(1n, 0, 1, "0x01").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(NotSent);
  });

  it("a relayed answer never uses what the key keeps for its own steps", async () => {
    const { s, chain } = rpc();
    s.balance = (RELAY_GAS + KEEPER_RESERVE_GAS) * 2n - 1n;
    await expect(chain.relayNotReceived(1n, 0, 1, "0x01")).rejects.toThrow(NotSent);
    expect(s.sent).toEqual([]);
    s.balance += 1n;
    await chain.relayNotReceived(1n, 0, 1, "0x01");
    expect(s.sent).toHaveLength(1);
  });

  it("a step that may pay out gets room for the payees' own contracts; one the escrow refuses is not sent", async () => {
    const { s, open, SENT, chain } = rpc();
    open(1n, [{ state: SENT, due: 900n }], 90n);
    s.refuses = true;
    await expect(chain.send("settle", [1n, 0n])).rejects.toThrow(NotSent);
    s.refuses = false;
    await chain.send("settle", [1n, 0n]);
    expect(s.settleGas).toEqual([100_000n + PAYOUT_ROOM]);
  });
});
