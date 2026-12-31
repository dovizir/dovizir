/** Toman large-payment splitter: fewest parts, branches first, every bank limit, decline + reassign. */
import { describe, expect, it } from "vitest";
import {
  arrivalTime,
  DEFAULT_BANK_LIMITS as L,
  planViolations,
  reassign,
  receiveRoom,
  splitPayment,
  type BankAccount,
  type Candidate,
  type Part,
  type SplitInput,
} from "../src/toman-split.js";

const M = 1_000_000n;
/** Tehran local time (UTC+3:30) → epoch ms. */
const teh = (iso: string) => Date.parse(`${iso}+03:30`);
const WED_0900 = teh("2026-12-30T09:00:00"); // a working day
const WED_1800 = teh("2026-12-30T18:00:00");

const acc = (id: string, bank: string, extra: Partial<BankAccount> = {}): BankAccount => ({
  id,
  bank,
  kind: "personal",
  receives: true,
  pays: true,
  ...extra,
});

const sum = (ps: Part[]) => ps.reduce((s, p) => s + p.amount, 0n);

function sellInput(amount: bigint, candidates: Candidate[], over: Partial<SplitInput> = {}): SplitInput {
  return {
    amount,
    direction: "customerSells",
    now: WED_0900,
    promisedBy: WED_1800,
    candidates,
    limits: L,
    customer: { hasCard: false },
    ...over,
  };
}

/** The design's done case: 10,000 USDT at 290,000 toman = 2.9 billion toman. */
function bigSale(): SplitInput {
  const candidates: Candidate[] = [
    { id: "sarraf", role: "sarraf", readyToPay: 1_200n * M, accounts: [acc("melli-biz", "melli", { kind: "business" })] },
    { id: "branch1", role: "branch", readyToPay: 700n * M, accounts: [acc("mellat", "mellat"), acc("saman", "saman")] },
    {
      id: "branch2",
      role: "branch",
      readyToPay: 800n * M,
      accounts: [acc("mellat-a", "mellat"), acc("mellat-b", "mellat"), acc("pasargad", "pasargad"), acc("pos-only", "tejarat", { pays: false })],
    },
    { id: "shop1", role: "shop", readyToPay: 400n * M, accounts: [acc("tejarat", "tejarat")] },
    { id: "shop2", role: "shop", readyToPay: 200n * M, accounts: [acc("sepah", "sepah")] },
    { id: "shop3", role: "shop", readyToPay: 500n * M, accounts: [acc("keshavarzi-biz", "keshavarzi", { kind: "business" })] },
  ];
  return sellInput(10_000n * 290_000n, candidates);
}

describe("10,000 USDT sale at 290,000 toman (design done criterion)", () => {
  it("splits 2.9 billion toman into 7 parts within every limit, branches first", () => {
    const input = bigSale();
    expect(input.amount).toBe(2_900n * M);
    const r = splitPayment(input);
    expect(r.shortfall).toBe(0n);
    expect(r.total).toBe(input.amount);
    expect(sum(r.parts)).toBe(input.amount);
    expect(r.parts).toHaveLength(7);
    expect(planViolations(input, r.parts)).toEqual([]);
    // The sarraf's business account sends a billion in one ساتنا.
    expect(r.parts[0]).toMatchObject({ candidateId: "sarraf", method: "satna", amount: 1_000n * M });
    // Branches are used up before any shop.
    const firstShop = r.parts.findIndex((p) => p.role === "shop");
    expect(r.parts.slice(firstShop).every((p) => p.role === "shop")).toBe(true);
    const byCand = (id: string) => sum(r.parts.filter((p) => p.candidateId === id));
    expect(byCand("branch1")).toBe(600n * M); // ready 700M, but two banks × 300M
    expect(byCand("branch2")).toBe(600n * M); // two Mellat accounts share one 300M limit
    expect(r.parts.some((p) => p.from.accountId === "pos-only")).toBe(false);
    // every part arrives before the promised time
    expect(r.parts.every((p) => p.arrivesAt <= input.promisedBy)).toBe(true);
    expect(r.lateMethods).toEqual([]);
  });

  it("reassigns a declined part, dividing it when no one can take it whole", () => {
    const input = bigSale();
    const plan = splitPayment(input);
    const declined = plan.parts.find((p) => p.candidateId === "branch1" && p.from.accountId === "mellat")!;
    expect(declined.amount).toBe(300n * M);
    // 30 minutes later the representative declines; after 13:00 ساتنا is gone too.
    const later = { ...input, now: teh("2026-12-30T13:30:00") };
    const r = reassign(declined, { input: later, parts: plan.parts });
    expect(r.shortfall).toBe(0n);
    expect(r.total).toBe(input.amount);
    expect(r.parts).toHaveLength(plan.parts.length - 1 + r.newParts.length);
    expect(r.parts.some((p) => p.id === declined.id)).toBe(false);
    expect(r.newParts.length).toBeGreaterThan(1); // divided
    expect(sum(r.newParts)).toBe(declined.amount);
    expect(r.newParts.every((p) => p.candidateId !== "branch1")).toBe(true);
    expect(r.newParts.map((p) => p.method)).not.toContain("satna");
    expect(r.declinedBy).toEqual(["branch1"]);
    expect(new Set(r.parts.map((p) => p.id)).size).toBe(r.parts.length);
    expect(planViolations(input, r.parts)).toEqual([]); // limits are per day, so the morning input still applies
  });

  it("a second decline keeps the first decliner out and reports what is missing", () => {
    const input = bigSale();
    const plan = splitPayment(input);
    const first = plan.parts.find((p) => p.candidateId === "branch1")!;
    const r1 = reassign(first, { input, parts: plan.parts });
    expect(r1.shortfall).toBe(0n);
    const sarrafPart = r1.parts.find((p) => p.candidateId === "sarraf")!;
    const r2 = reassign(sarrafPart, { input, parts: r1.parts, declinedBy: r1.declinedBy });
    expect(r2.declinedBy).toEqual(["branch1", "sarraf"]);
    expect(r2.newParts.every((p) => !["branch1", "sarraf"].includes(p.candidateId))).toBe(true);
    expect(r2.shortfall).toBeGreaterThan(0n);
    expect(r2.total + r2.shortfall).toBe(input.amount);
  });

  it("rejects a part that is not in the plan", () => {
    const input = bigSale();
    const plan = splitPayment(input);
    expect(() => reassign({ ...plan.parts[0], id: "p99" }, { input, parts: plan.parts })).toThrow(/not in the plan/);
  });
});

describe("limits", () => {
  const fast = { promisedBy: WED_0900 + 5 * 60_000 }; // only instant methods arrive in time

  it("five پل a day into the customer's شبا, then a shortfall", () => {
    const reps: Candidate[] = ["a", "b", "c", "d", "e", "f"].map((b) => ({
      id: `rep-${b}`,
      role: "branch",
      readyToPay: 1_000n * M,
      accounts: [acc(`acc-${b}`, `bank-${b}`)],
    }));
    const input = sellInput(1_200n * M, reps, fast);
    const r = splitPayment(input);
    expect(r.parts.map((p) => p.method)).toEqual(["pol", "pol", "pol", "pol", "pol"]);
    expect(r.total).toBe(1_000n * M);
    expect(r.shortfall).toBe(200n * M);
    expect(r.lateMethods).toEqual(["paya", "satna"]);
    expect(planViolations(input, r.parts)).toEqual([]);
  });

  it("counts پل the customer already received today", () => {
    const reps: Candidate[] = [{ id: "r", role: "branch", readyToPay: 900n * M, accounts: [acc("x", "x"), acc("y", "y"), acc("z", "z")] }];
    const r = splitPayment(sellInput(600n * M, reps, { ...fast, customer: { polReceivedToday: 4 } }));
    expect(r.parts).toHaveLength(1);
    expect(r.shortfall).toBe(400n * M);
  });

  it("uses کارت به کارت only when the customer gave a card, up to 15M a day per card", () => {
    const reps: Candidate[] = [{ id: "r", role: "branch", readyToPay: 900n * M, accounts: [acc("x", "x")] }];
    const noCard = splitPayment(sellInput(250n * M, reps, fast));
    expect(noCard.parts.map((p) => [p.method, p.amount])).toEqual([["pol", 200n * M]]);
    const card = splitPayment(sellInput(250n * M, reps, { ...fast, customer: { hasCard: true } }));
    expect(card.parts.map((p) => [p.method, p.amount])).toEqual([["pol", 200n * M], ["card", 15n * M]]);
    expect(card.shortfall).toBe(35n * M);
  });

  it("accounts at one bank share one daily limit; different banks add up", () => {
    const same: Candidate[] = [{ id: "r", role: "branch", readyToPay: 2_000n * M, accounts: [acc("a", "melli"), acc("b", "melli")] }];
    expect(splitPayment(sellInput(1_000n * M, same)).total).toBe(300n * M);
    const diff: Candidate[] = [{ id: "r", role: "branch", readyToPay: 2_000n * M, accounts: [acc("a", "melli"), acc("b", "mellat")] }];
    expect(splitPayment(sellInput(1_000n * M, diff)).total).toBe(600n * M);
  });

  it("today's and this month's usage reduce what is left; the month can bind first", () => {
    const c = (usage: BankAccount["usage"]): Candidate[] => [
      { id: "r", role: "branch", readyToPay: 2_000n * M, accounts: [acc("a", "melli", { usage })] },
    ];
    expect(splitPayment(sellInput(1_000n * M, c({ sentToday: 250n * M, sentThisMonth: 250n * M }))).total).toBe(50n * M);
    expect(splitPayment(sellInput(1_000n * M, c({ sentThisMonth: 1_400n * M }))).total).toBe(100n * M);
    const polUsed = splitPayment(sellInput(1_000n * M, c({ sentToday: 190n * M, sentTodayBy: { pol: 190n * M } }), fast));
    expect(polUsed.parts.map((p) => [p.method, p.amount])).toEqual([["pol", 10n * M]]);
  });

  it("a representative can lower their own limits, never raise them", () => {
    const c: Candidate[] = [
      {
        id: "r",
        role: "branch",
        readyToPay: 2_000n * M,
        accounts: [acc("a", "melli")],
        limits: { person: { personal: { daily: 100n * M } }, methods: { pol: { perDay: 999_999n * M } } },
      },
    ];
    expect(splitPayment(sellInput(1_000n * M, c)).total).toBe(100n * M);
    expect(splitPayment(sellInput(1_000n * M, c, fast)).total).toBe(100n * M);
  });

  it("پایا is at most 300M per transfer; ساتنا needs at least 200M", () => {
    const c: Candidate[] = [{ id: "r", role: "branch", readyToPay: 2_000n * M, accounts: [acc("a", "melli", { kind: "business" })] }];
    const afterCutoff = { now: teh("2026-12-30T13:30:00") };
    const r = splitPayment(sellInput(700n * M, c, afterCutoff));
    expect(r.parts.map((p) => [p.method, p.amount])).toEqual([
      ["paya", 300n * M],
      ["paya", 300n * M],
      ["pol", 100n * M],
    ]);
    const small = splitPayment(sellInput(150n * M, c));
    expect(small.parts.map((p) => p.method)).not.toContain("satna");
    const edited: Part[] = [{ ...small.parts[0], method: "satna" }];
    expect(planViolations(sellInput(150n * M, c), edited)[0]).toMatch(/exceeds/);
  });

  it("only ready-to-pay counts, and receive-only accounts never pay", () => {
    const c: Candidate[] = [
      { id: "r", role: "branch", readyToPay: 120n * M, accounts: [acc("pos", "melli", { pays: false, kind: "business" }), acc("a", "mellat")] },
    ];
    const r = splitPayment(sellInput(1_000n * M, c));
    expect(r.total).toBe(120n * M);
    expect(r.parts.every((p) => p.from.accountId === "a")).toBe(true);
  });

  it("branches before shops even when one shop could do it in fewer parts", () => {
    const c: Candidate[] = [
      { id: "shop", role: "shop", readyToPay: 1_000n * M, accounts: [acc("s", "melli", { kind: "business" })] },
      { id: "b1", role: "branch", readyToPay: 300n * M, accounts: [acc("x", "x")] },
      { id: "b2", role: "branch", readyToPay: 300n * M, accounts: [acc("y", "y")] },
    ];
    const r = splitPayment(sellInput(500n * M, c));
    expect(r.parts.map((p) => p.candidateId)).toEqual(["b1", "b2"]);
  });

  it("fewest parts: the largest channel goes first", () => {
    const c: Candidate[] = [
      { id: "small", role: "branch", readyToPay: 300n * M, accounts: [acc("x", "x")] },
      { id: "big", role: "branch", readyToPay: 900n * M, accounts: [acc("y", "y", { kind: "business" })] },
    ];
    const r = splitPayment(sellInput(900n * M, c));
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]).toMatchObject({ candidateId: "big", method: "satna" });
  });

  it("nothing arrives in time → the whole amount is short", () => {
    const c: Candidate[] = [{ id: "r", role: "branch", readyToPay: 300n * M, accounts: [acc("x", "x")] }];
    const r = splitPayment(sellInput(100n * M, c, { promisedBy: WED_0900 - 1 }));
    expect(r.parts).toEqual([]);
    expect(r.shortfall).toBe(100n * M);
    expect(r.lateMethods).toEqual(["card", "pol", "paya", "satna"]);
  });

  it("rejects duplicate candidates and accounts", () => {
    const a: Candidate = { id: "r", role: "branch", readyToPay: 1n, accounts: [acc("x", "x")] };
    expect(() => splitPayment(sellInput(1n, [a, a]))).toThrow(/duplicate candidate/);
    expect(() => splitPayment(sellInput(1n, [{ ...a, accounts: [acc("x", "x"), acc("x", "y")] }]))).toThrow(/duplicate account/);
  });
});

describe("arrival times", () => {
  const A = L.arrival;
  it("کارت به کارت and پل arrive at once", () => {
    expect(arrivalTime("card", WED_0900, A)).toBe(WED_0900);
    expect(arrivalTime("pol", WED_0900, A)).toBe(WED_0900);
  });
  it("پایا arrives at the next round; on Friday there is one round", () => {
    expect(arrivalTime("paya", WED_0900, A)).toBe(teh("2026-12-30T10:45:00"));
    expect(arrivalTime("paya", teh("2026-12-30T19:00:00"), A)).toBe(teh("2026-12-31T03:45:00"));
    expect(arrivalTime("paya", teh("2027-01-01T09:00:00"), A)).toBe(teh("2027-01-01T13:45:00"));
    expect(arrivalTime("paya", teh("2027-01-01T14:00:00"), A)).toBe(teh("2027-01-02T03:45:00"));
  });
  it("ساتنا arrives the same working day only before 13:00", () => {
    expect(arrivalTime("satna", WED_0900, A)).toBe(teh("2026-12-30T17:00:00"));
    expect(arrivalTime("satna", teh("2026-12-30T13:00:00"), A)).toBe(teh("2026-12-31T17:00:00"));
    expect(arrivalTime("satna", teh("2027-01-01T09:00:00"), A)).toBe(teh("2027-01-02T17:00:00"));
    expect(arrivalTime("satna", WED_0900, { ...A, holidays: ["2026-12-30", "2026-12-31"] })).toBe(teh("2027-01-02T17:00:00"));
  });
});

describe("customer buys: the customer pays into representatives' accounts", () => {
  const customer = { accounts: [acc("c-melli", "melli", { receives: false }), acc("c-mellat", "mellat", { receives: false })] };
  const buy = (amount: bigint, candidates: Candidate[]): SplitInput => ({
    amount,
    direction: "customerBuys",
    now: WED_0900,
    promisedBy: WED_1800,
    candidates,
    limits: L,
    customer,
  });

  it("the customer's own per-bank limits bound the split", () => {
    const reps: Candidate[] = [
      { id: "b1", role: "branch", readyToPay: 0n, held: 0n, ceiling: 5_000n * M, accounts: [acc("r1", "saman")] },
      { id: "b2", role: "branch", readyToPay: 0n, held: 0n, ceiling: 5_000n * M, accounts: [acc("r2", "pasargad")] },
    ];
    const input = buy(1_000n * M, reps);
    const r = splitPayment(input);
    expect(r.total).toBe(600n * M); // two banks × 300M personal
    expect(r.shortfall).toBe(400n * M);
    expect(r.parts.every((p) => p.from.owner === "customer" && p.to.owner !== "customer")).toBe(true);
    expect(planViolations(input, r.parts)).toEqual([]);
  });

  it("receive room: one day's sending, less what is held, within the ceiling", () => {
    const rep = (over: Partial<Candidate>): Candidate => ({
      id: "r",
      role: "branch",
      readyToPay: 0n,
      held: 0n,
      accounts: [acc("a", "melli"), acc("b", "mellat")],
      ...over,
    });
    expect(receiveRoom(rep({}), L)).toBe(600n * M);
    expect(receiveRoom(rep({ held: 450n * M }), L)).toBe(150n * M);
    expect(receiveRoom(rep({ ceiling: 100n * M, held: 40n * M }), L)).toBe(60n * M);
    expect(receiveRoom(rep({ held: 700n * M }), L)).toBe(0n);
    // today's sending limit reached on every bank → receives nothing
    const used = { sentToday: 300n * M, sentThisMonth: 300n * M };
    expect(receiveRoom(rep({ accounts: [acc("a", "melli", { usage: used })] }), L)).toBe(0n);
    // less than a day left this month → that smaller amount
    expect(receiveRoom(rep({ accounts: [acc("a", "melli", { usage: { sentThisMonth: 1_400n * M } })] }), L)).toBe(100n * M);
  });

  it("only accounts marked receives take customer transfers", () => {
    const reps: Candidate[] = [
      { id: "b", role: "branch", readyToPay: 0n, accounts: [acc("pay-only", "saman", { receives: false }), acc("in", "saman")] },
    ];
    const r = splitPayment(buy(100n * M, reps));
    expect(r.parts.every((p) => p.to.accountId === "in")).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Properties (seeded, no extra dependency)                                   */
/* -------------------------------------------------------------------------- */

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInput(seed: number): SplitInput {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const banks = ["melli", "mellat", "saman", "sepah", "tejarat", "pasargad"];
  const tomans = (maxM: number) => BigInt(Math.floor(r() * maxM)) * M + BigInt(Math.floor(r() * 1_000_000));
  const randAcc = (i: number): BankAccount =>
    acc(`a${i}`, pick(banks), {
      kind: r() < 0.25 ? "business" : "personal",
      receives: r() < 0.8,
      pays: r() < 0.8,
      hasCard: r() < 0.7,
      usage: r() < 0.5 ? { sentToday: tomans(150), sentThisMonth: tomans(900) + 150n * M, sentTodayBy: { pol: tomans(80), card: tomans(10) }, receivedTodayBy: { pol: Math.floor(r() * 6) } } : undefined,
    });
  const n = 1 + Math.floor(r() * 7);
  const candidates: Candidate[] = Array.from({ length: n }, (_, i) => ({
    id: `c${i}`,
    role: i === 0 ? "sarraf" : pick(["branch", "shop"] as const),
    readyToPay: tomans(1_500),
    held: tomans(600),
    ceiling: r() < 0.5 ? tomans(2_000) : null,
    accounts: Array.from({ length: 1 + Math.floor(r() * 3) }, (_, j) => randAcc(j)),
    limits: r() < 0.2 ? { person: { personal: { daily: tomans(300) } } } : undefined,
  }));
  const now = WED_0900 + Math.floor(r() * 3 * 24 * 60) * 60_000;
  const buys = r() < 0.4;
  return {
    amount: tomans(4_000) + 1n,
    direction: buys ? "customerBuys" : "customerSells",
    now,
    promisedBy: now + Math.floor(r() * 30 * 60) * 60_000,
    candidates,
    limits: L,
    customer: buys
      ? { accounts: Array.from({ length: 1 + Math.floor(r() * 3) }, (_, j) => acc(`cust${j}`, pick(banks))) }
      : { hasCard: r() < 0.5, polReceivedToday: Math.floor(r() * 6) },
  };
}

describe("properties over 500 random cases", () => {
  it("parts + shortfall = amount, every part valid and on time, branches before shops", () => {
    let withParts = 0, covered = 0, multi = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const input = randomInput(seed);
      const r = splitPayment(input);
      if (r.parts.length) withParts++;
      if (r.parts.length > 1) multi++;
      if (r.shortfall === 0n) covered++;
      const ctx = `seed ${seed}`;
      expect(sum(r.parts), ctx).toBe(r.total);
      expect(r.total + r.shortfall, ctx).toBe(input.amount);
      expect(r.shortfall >= 0n, ctx).toBe(true);
      expect(planViolations(input, r.parts), ctx).toEqual([]);
      for (const p of r.parts) {
        expect(p.amount > 0n, ctx).toBe(true);
        expect(p.arrivesAt <= input.promisedBy, ctx).toBe(true);
      }
      const firstShop = r.parts.findIndex((p) => p.role === "shop");
      if (firstShop >= 0) expect(r.parts.slice(firstShop).every((p) => p.role === "shop"), ctx).toBe(true);
      // the customer's شبا never gets more than five پل
      if (input.direction === "customerSells") {
        const already = (input.customer as { polReceivedToday?: number }).polReceivedToday ?? 0;
        expect(r.parts.filter((p) => p.method === "pol").length + already, ctx).toBeLessThanOrEqual(Math.max(5, already));
      }
      // sells: no candidate pays more than ready to pay
      if (input.direction === "customerSells")
        for (const c of input.candidates)
          expect(sum(r.parts.filter((p) => p.candidateId === c.id)) <= c.readyToPay, ctx).toBe(true);
    }
    // the generator exercises real splits, not only empty or trivial ones
    expect(withParts).toBeGreaterThan(250);
    expect(multi).toBeGreaterThan(150);
    expect(covered).toBeGreaterThan(50);
  });

  it("reassigning any part keeps the plan valid and never uses the decliner again", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const input = randomInput(seed);
      const plan = splitPayment(input);
      if (plan.parts.length === 0) continue;
      const declined = plan.parts[seed % plan.parts.length];
      const r = reassign(declined, { input, parts: plan.parts });
      const ctx = `seed ${seed}`;
      expect(r.total + r.shortfall, ctx).toBe(input.amount);
      expect(r.newParts.every((p) => p.candidateId !== declined.candidateId), ctx).toBe(true);
      expect(planViolations(input, r.parts), ctx).toEqual([]);
      expect(new Set(r.parts.map((p) => p.id)).size, ctx).toBe(r.parts.length);
    }
  });
});
