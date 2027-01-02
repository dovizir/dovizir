// Flows 3 and 4, large orders with splitting, over HTTP against a fake escrow:
// a 10,000 USDT sale split within every bank limit (branches before shops,
// at most 12 parts), one part declined and given to someone else, one part
// never paid and given back so the hawala is divided by what arrived; the
// shortfall said before any firm price; a large purchase paid into several
// representatives' accounts over two days, each confirmed from its bank; the
// 30 minutes to accept; the account numbers released only to the payer of
// that part; receipts used once; and that members and shops never see an
// address. Plus the pure multi-day splitter and the rates' cost warning.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { decodeAbiParameters, verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  rateCostWarning,
  rateSpreadBps,
  tomanRepPayload,
} from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { loadDataKey } from "../src/toman-crypto.js";
import { registerTomanRoutes } from "../src/toman-routes.js";
import type { EscrowChain, FundedDeal, PartNow } from "../src/toman-escrow-chain.js";
import { DEFAULT_BANK_LIMITS, planViolationsOverDays, splitOverDays, type Candidate, type PlanDay } from "../src/toman-split.js";
import { usdtOfParts } from "../src/toman-orders.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const ESCROW = "0x7777777777777777777777777777777777777777";
const ZERO = "0x0000000000000000000000000000000000000000";
const key = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const sarraf = key(11); // the customer's own sarraf; also its own branch
const branch = key(12); // a branch: nobody's member
const shop1 = key(13);
const shop2 = key(14);
const shop3 = key(15);
const cust = key(16);
const other = key(17); // another member of the sarraf
const lo = (a: PrivateKeyAccount | string) => (typeof a === "string" ? a : a.address).toLowerCase();
// Thursday 14 January 2027, 11:30 in Tehran: a working day, before ساتنا's 13:00 cut.
const T = 1_799_913_600;
const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const M = 1_000_000n;
const USDT = 1_000_000n;
const png = (tag: string) => `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d494844520000006400000050", "hex"), Buffer.from(tag)]).toString("base64")}`;
const SHEBA = "IR820540102680020817909002"; // Parsian (054)

/** A 16-digit card number with a valid Luhn check digit. */
function card(prefix = "603799123456789"): string {
  for (let dd = 0; dd < 10; dd++) {
    const c = prefix + dd;
    let sum = 0;
    for (let i = 0; i < 16; i++) {
      let x = Number(c[15 - i]);
      if (i % 2 === 1) (x *= 2), x > 9 && (x -= 9);
      sum += x;
    }
    if (sum % 10 === 0) return c;
  }
  throw new Error("no check digit");
}

/** A valid شبا for a bank code (mod-97 check digits). */
function sheba(bank: string, rest = "0000000000000000000123"): string {
  const bban = `${bank.padStart(3, "0")}${rest}`.slice(0, 22).padEnd(22, "0");
  const n = BigInt(`${bban}182700`);
  const check = String(98n - (n % 97n)).padStart(2, "0");
  return `IR${check}${bban}`;
}

type ChainPart = PartNow & { payer: string };

function setup() {
  const db = openDb(":memory:");
  const home = new Map<string, string>([
    [lo(shop1), lo(sarraf)],
    [lo(shop2), lo(sarraf)],
    [lo(shop3), lo(sarraf)],
    [lo(cust), lo(sarraf)],
    [lo(other), lo(sarraf)],
  ]);
  const clock = { t: T };
  const certified = new Set([lo(sarraf)]);
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024 });
  const dataKey = loadDataKey({ TOMAN_DATA_KEY: "cd".repeat(32) });
  const chain = { funded: new Map<string, FundedDeal[]>(), parts: new Map<bigint, ChainPart[]>(), used: new Set<string>(), next: 1n };
  const linked: [bigint, number][] = [];
  const escrow: EscrowChain = {
    address: ESCROW,
    fundedIn: async (h) => chain.funded.get(h) ?? [],
    partsOf: async (id, count) => chain.parts.get(id)!.slice(0, count).map((p) => ({ ...p })),
    partCount: async (id) => chain.parts.get(id)!.length,
    evidenceUsed: async (h) => chain.used.has(h),
    floatOf: async () => 0n,
    floatSetIn: async () => [],
    floatDealsFrom: async (b: bigint) => ({ deals: [], next: b }),
    hawalaSent: async () => null,
    openedFrom: async (b: bigint) => ({ deals: opened.slice(Number(b)), next: BigInt(opened.length), atHead: true }),
  };
  const opened: { dealId: bigint; owner: string; amount: bigint; txHash: `0x${string}` }[] = [];
  const routes = registerTomanRoutes(app, {
    db,
    chainId: CHAIN,
    guard: GUARD,
    chain: { verifyTypedData: async (x: any) => verifyTypedData(x) },
    key: dataKey,
    reader: (req) => (typeof req.headers["x-who"] === "string" ? req.headers["x-who"] : null),
    maintainer: async () => null,
    homeOf: (x) => home.get(x.toLowerCase()),
    isSarraf: (x) => certified.has(x.toLowerCase()) || [...home.values()].includes(x.toLowerCase()),
    isCertified: (x) => certified.has(x.toLowerCase()),
    sarrafName: (x) => (x === lo(sarraf) ? "Sarafi Golestan" : null),
    handleOf: (x) => ({ [lo(shop1)]: "shop-one", [lo(shop2)]: "shop-two", [lo(shop3)]: "shop-three", [lo(branch)]: "branch-north", [lo(cust)]: "sara" })[x] ?? null,
    escrow,
    onLinked: (...x) => void linked.push(x),
    now: () => clock.t,
  });
  const as = (who?: PrivateKeyAccount) => (who ? { "x-who": lo(who) } : {});
  const get = (url: string, who?: PrivateKeyAccount) => app.inject({ method: "GET", url, headers: as(who) });
  const post = (url: string, who: PrivateKeyAccount | undefined, payload: object) => app.inject({ method: "POST", url, headers: as(who), payload });
  db.prepare(
    `INSERT OR REPLACE INTO indicative_rates (sarraf, fiat, buy_rate, sell_rate, min_usdt, max_usdt, effective_from, nonce, signature, updated_at)
     VALUES (?, 'IRR', '2900000', '2920000', '1', '100000', 0, 1, '0x', 0)`,
  ).run(lo(sarraf));

  let n = 0;
  const nameCheck = async (member = cust, name = "Sara Karimi") => {
    const check = { sarraf: lo(sarraf), member: lo(member), name, method: "in-person" as const, issuedAt: clock.t - n++ };
    const signature = await sarraf.signTypedData(
      buildNameCheckTypedData({ ...check, sarraf: sarraf.address, member: member.address, issuedAt: BigInt(check.issuedAt) }, CHAIN, GUARD) as never,
    );
    expect((await post("/toman/names", undefined, { check, signature })).statusCode).toBe(201);
  };
  const appoint = async (rep: PrivateKeyAccount, kind: "branch" | "shop", over: Record<string, unknown> = {}) => {
    const t = { kind, ceiling: "5000000000", workingAmount: "0", pays: ["card", "pol", "paya", "satna"], receives: [] as string[], commissionBps: 10, paused: false, ...over };
    const issuedAt = clock.t - n++;
    const signature = await sarraf.signTypedData(
      buildTomanActionTypedData({ party: sarraf.address, subject: lo(rep), action: "appoint", payload: tomanRepPayload(t as never), issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    const r = await post("/toman/reps", sarraf, { appoint: { sarraf: sarraf.address, representative: lo(rep), ...t, issuedAt }, signature });
    expect(r.statusCode).toBe(201);
  };
  const signAll = async (rep: PrivateKeyAccount, who: PrivateKeyAccount) => {
    const l = (await get(`/toman/reps/${rep.address}/ledger`, who)).json();
    const side = who === rep ? "representative" : "sarraf";
    const hashes = l.entries.filter((e: any) => !e.signedBy[side]).map((e: any) => e.hash);
    if (!hashes.length) return;
    const issuedAt = clock.t - n++;
    const signature = await who.signTypedData(
      buildTomanLedgerSignTypedData({ party: who.address, representative: rep.address, entries: hashes, issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    expect((await post(`/toman/reps/${rep.address}/ledger/sign`, who, { hashes, issuedAt, signature })).statusCode).toBe(200);
  };
  /** An account of `rep`; `held` toman recorded into it (both sides sign). */
  const account = async (rep: PrivateKeyAccount, bank: string, kind: "personal" | "business", held: bigint, extra: Record<string, unknown> = {}) => {
    const r = await post("/toman/rep/accounts", rep, { bank, kind, receives: true, pays: true, hasCard: true, nickname: bank, ...extra });
    expect(r.statusCode).toBe(201);
    const id = r.json().account.id as string;
    if (held > 0n) {
      expect((await post(`/toman/reps/${rep.address}/ledger`, rep, { entries: [{ kind: "receive", amount: String(held), account: id, method: "transfer", ref: `seed-${bank}-${n++}` }] })).statusCode).toBe(201);
      if (rep !== sarraf) await signAll(rep, rep);
      await signAll(rep, sarraf);
      if (rep === sarraf) await signAll(rep, rep);
    }
    return id;
  };
  /** The funding transaction, as the escrow's events would show it (from the fund call the app was given). */
  const fund = (o: any, f: { data: string }, tx: string) => {
    const [, , finish, legs] = decodeAbiParameters(
      [{ type: "uint8" }, { type: "address" }, { type: "uint256" }, { type: "tuple[]", components: [{ name: "amount", type: "uint256" }, { name: "who", type: "address" }, { name: "payee", type: "address" }] }],
      f.data as `0x${string}`,
    ) as any;
    const id = chain.next++;
    const sells = o.direction === "sell";
    const parts = (legs as any[]).map((l, i) => ({ id: i, amount: l.amount as bigint, who: lo(l.who), toWho: false }));
    chain.funded.set(tx, [
      {
        dealId: id,
        owner: sells ? lo(cust) : lo(sarraf),
        sarraf: lo(sarraf),
        customer: lo(cust),
        trancheId: BigInt(sarraf.address),
        amount: BigInt(o.usdt),
        payBy: clock.t + Number(finish),
        customerPays: !sells,
        floatRep: ZERO,
        block: 10,
        blockTime: clock.t,
        parts,
      },
    ]);
    opened.push({ dealId: id, owner: sells ? lo(cust) : lo(sarraf), amount: BigInt(o.usdt), txHash: tx as `0x${string}` });
    chain.parts.set(id, parts.map((p) => ({ id: p.id, state: "waiting", amount: p.amount, toPayee: 0n, paid: false, drawBlock: 0n, judge1: ZERO, payer: p.who })));
    return { id, finish: Number(finish), legs: legs as any[] };
  };
  const setPart = (id: bigint, i: number, f: Partial<ChainPart>) => {
    const ps = chain.parts.get(id)!;
    ps[i] = { ...ps[i]!, ...f };
  };
  /** The escrow's release: once nothing waits or is sent, every confirmed part is paid. */
  const release = (id: bigint) => {
    const ps = chain.parts.get(id)!;
    if (ps.some((p) => p.state === "waiting" || p.state === "sent")) return;
    for (const p of ps) if (p.state === "confirmed") Object.assign(p, { state: "closed", paid: true, toPayee: p.amount });
  };
  return { db, app, home, certified, clock, chain, linked, get, post, nameCheck, appoint, account, signAll, fund, setPart, release, routes };
}

/** The sarraf (its own branch), a branch, three shops, each with toman and accounts that can send it. */
async function sellers(s: ReturnType<typeof setup>) {
  await s.appoint(sarraf, "branch");
  await s.appoint(branch, "branch");
  await s.appoint(shop1, "shop");
  await s.appoint(shop2, "shop");
  await s.appoint(shop3, "shop");
  const acc = {
    sarraf: await s.account(sarraf, "melli", "business", 1_200n * M),
    branchBiz: await s.account(branch, "mellat", "business", 1_000n * M),
    branchMine: await s.account(branch, "saderat", "personal", 300n * M),
    shop1: await s.account(shop1, "tejarat", "personal", 400n * M),
    shop2: await s.account(shop2, "sepah", "personal", 400n * M),
    shop3: await s.account(shop3, "refah", "personal", 400n * M),
  };
  return acc;
}

const ask = (s: ReturnType<typeof setup>, usdt: bigint, over: object = {}) =>
  s.post("/toman/orders", cust, { direction: "sell", usdt: String(usdt), accounts: [{ sheba: SHEBA, holder: "Sara Karimi" }], ...over });

describe("the splitter over several days", () => {
  const acct = (id: string, bank: string, kind: "personal" | "business") => ({ id, bank, kind, receives: true, pays: true });
  it("10,000 USDT (2.9 billion toman) sold in one day: every part within every bank limit, branches first, at most 12 parts", () => {
    const now = (T + 0) * 1000;
    const candidates: Candidate[] = [
      { id: "sarraf", role: "sarraf", accounts: [acct("a", "melli", "business")], readyToPay: 1_000n * M, readyAllDays: 1_200n * M },
      { id: "branch", role: "branch", accounts: [acct("b", "mellat", "business"), acct("c", "saderat", "personal")], readyToPay: 1_300n * M },
      { id: "shop1", role: "shop", accounts: [acct("d", "tejarat", "personal")], readyToPay: 300n * M },
      { id: "shop2", role: "shop", accounts: [acct("e", "sepah", "personal")], readyToPay: 300n * M },
    ];
    const base = { amount: 2_900n * M, direction: "customerSells" as const, promisedBy: now + 3 * 86_400_000, limits: DEFAULT_BANK_LIMITS };
    const days: PlanDay[] = [{ now, candidates, customer: { hasCard: false } }];
    const r = splitOverDays(base, days);
    expect(r.shortfall).toBe(0n);
    expect(r.total).toBe(2_900n * M);
    expect(r.parts.length).toBeLessThanOrEqual(12);
    expect(planViolationsOverDays(base, days, r.parts)).toEqual([]);
    // Branches (and the sarraf) carry what they can before any shop.
    const firstShop = r.parts.findIndex((p) => p.role === "shop");
    expect(r.parts.slice(firstShop).every((p) => p.role === "shop")).toBe(true);
    expect(r.parts.filter((p) => p.role !== "shop").reduce((x, p) => x + p.amount, 0n)).toBe(2_300n * M);
    // One person's bank sends at most 1 billion a day from a business account, 300 million from a personal one.
    for (const p of r.parts) expect(p.amount).toBeLessThanOrEqual(p.candidateId === "shop1" || p.candidateId === "shop2" || p.from.accountId === "c" ? 300n * M : 1_000n * M);
    // An edited plan that sends 1.1 billion from the sarraf's one account is refused.
    const bad = r.parts.map((p) => (p.candidateId === "sarraf" ? { ...p, amount: 1_100n * M } : p));
    expect(planViolationsOverDays(base, days, bad).join(" ")).toMatch(/exceeds what this channel may carry/);
  });

  it("a large purchase over two days: the customer's two accounts within their per-day limits, the representatives within their room", () => {
    const now = T * 1000;
    const day1 = now + 22 * 3600_000;
    const reps = (): Candidate[] => [
      { id: "branch", role: "branch", accounts: [{ ...acct("r1", "mellat", "personal"), hasSheba: true }], readyToPay: 0n, held: 0n, ceiling: 2_000n * M },
      { id: "shop", role: "shop", accounts: [{ ...acct("r2", "tejarat", "business"), hasSheba: true }], readyToPay: 0n, held: 0n, ceiling: 2_000n * M },
    ];
    const customer = { accounts: [{ id: "c0", bank: "parsian", kind: "personal" as const, receives: false, pays: true, hasCard: false }, { id: "c1", bank: "melli", kind: "personal" as const, receives: false, pays: true, hasCard: false }] };
    const base = { amount: 900n * M, direction: "customerBuys" as const, promisedBy: now + 5 * 86_400_000, limits: DEFAULT_BANK_LIMITS };
    const days: PlanDay[] = [
      { now, candidates: reps(), customer },
      { now: day1, candidates: reps(), customer },
    ];
    const r = splitOverDays(base, days);
    expect(r.shortfall).toBe(0n);
    // 300 million a day per account: 600 million on day 0, the rest on day 1.
    expect(r.parts.filter((p) => p.day === 0).reduce((x, p) => x + p.amount, 0n)).toBe(600n * M);
    expect(r.parts.filter((p) => p.day === 1).reduce((x, p) => x + p.amount, 0n)).toBe(300n * M);
    expect(planViolationsOverDays(base, days, r.parts)).toEqual([]);
    // The personal branch account can only send 300 million on: its room is used on day 0.
    expect(r.parts.filter((p) => p.to.owner === "branch").reduce((x, p) => x + p.amount, 0n)).toBeLessThanOrEqual(300n * M);
  });

  it("each part's hawala adds up to the whole", () => {
    const u = usdtOfParts(10_000n * USDT, 2_900n * M, [1_000n * M, 1_000n * M, 300n * M, 300n * M, 300n * M]);
    expect(u.reduce((a, b) => a + b, 0n)).toBe(10_000n * USDT);
    expect(u[1]).toBe(3_448_275_862n);
  });
});

describe("the rates' cost warning", () => {
  it("warns under about 0.6% apart, not above", () => {
    expect(rateSpreadBps(290_000n, 292_000n)).toBe(68);
    expect(rateCostWarning(290_000n, 292_000n)).toBe(false);
    expect(rateCostWarning(290_000n, 291_000n)).toBe(true);
    expect(rateCostWarning(2_900_000n, 2_917_000n)).toBe(true); // rial: 0.58%
    expect(rateCostWarning(292_000n, 290_000n)).toBe(true); // buying above selling
    expect(rateSpreadBps(0n, 1n)).toBeNull();
  });
});

describe("flow 3: a customer sells 10,000 USDT", () => {
  it("asks with a شبا; the sarraf's suggested split is within every limit; firm price; funded; one part declined and given to another; one never paid and given back: divided by what arrived", async () => {
    const s = setup();
    await s.nameCheck();
    const acc = await sellers(s);

    // A شبا is needed: a card alone is refused.
    expect((await s.post("/toman/orders", cust, { direction: "sell", usdt: "1000000", accounts: [{ card: card(), holder: "Sara Karimi" }] })).json().code).toBe("sheba-needed");
    // Above the largest deal: refused with the most.
    expect((await ask(s, 10_001n * USDT)).json()).toMatchObject({ code: "per-deal", mostUsdt: "10000000000" });
    const r = await ask(s, 10_000n * USDT);
    expect(r.statusCode).toBe(201);
    const o = r.json().order;
    expect(o).toMatchObject({ state: "asking", direction: "sell", usdt: "10000000000", accounts: [{ ends: "…9002", holder: "Sara Karimi", kind: "sheba" }] });
    expect(JSON.stringify(o)).not.toMatch(ADDR);
    // One open order at a time.
    expect((await ask(s, 1n * USDT)).json().code).toBe("open-order");

    // The suggested split: 2,900,000,000 toman, nothing missing, branches first.
    const plan = (await s.get(`/toman/orders/${o.id}/plan?rate=290000&days=1`, sarraf)).json();
    expect(plan).toMatchObject({ toman: "2900000000", shortfall: "0", violations: [], tooManyParts: false });
    expect(plan.parts.length).toBeLessThanOrEqual(12);
    const byRep = (rep: PrivateKeyAccount) => plan.parts.filter((p: any) => p.rep === lo(rep)).reduce((x: bigint, p: any) => x + BigInt(p.toman), 0n);
    expect(byRep(sarraf)).toBe(1_000n * M);
    expect(byRep(branch)).toBe(1_300n * M);
    expect(byRep(shop1) + byRep(shop2) + byRep(shop3)).toBe(600n * M);
    // Only the sarraf plans.
    expect((await s.get(`/toman/orders/${o.id}/plan`, cust)).statusCode).toBe(403);

    // An edited plan that breaks a limit is refused before any price is given.
    const edited = plan.parts.map((p: any, i: number) => (i === 0 ? { ...p, toman: String(BigInt(p.toman) + 100n * M) } : p)).map(({ handle, role, payOn, arrivesAt, ...p }: any) => p);
    const tooMuch = await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "290000", workingDays: 1, parts: edited });
    expect(tooMuch.statusCode).toBe(422);

    // The firm price: quoted for 15 minutes, the parts planned.
    const q = await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "290000", workingDays: 1 });
    expect(q.statusCode).toBe(201);
    const cv = (await s.get(`/toman/orders/${o.id}`, cust)).json();
    expect(cv).toMatchObject({ state: "quoted", rate: "290000", toman: "2900000000", quoteUntil: T + 900 });
    expect(cv.parts.every((p: any) => p.state === "waiting")).toBe(true);
    expect(JSON.stringify(cv.parts)).not.toMatch(ADDR);
    // The quote's toman is reserved: the sarraf's ready-to-pay is down by its parts.
    expect((await s.get("/toman/rep", sarraf)).json().figures.readyToPay).toBe("0");

    // The customer funds: kind 1, the sarraf, the promised finish time, one leg per part paid to the sarraf.
    expect(cv.fund.escrow).toBe(ESCROW);
    const f = s.fund(cv, cv.fund, `0x${"01".repeat(32)}`);
    expect(f.legs.every((l: any) => lo(l.payee) === lo(sarraf))).toBe(true);
    expect(f.legs.reduce((x: bigint, l: any) => x + l.amount, 0n)).toBe(10_000n * USDT);
    // Saturday 11:30 (Friday is not a working day), less the time since the quote.
    expect(f.finish).toBe(2 * 86_400);
    // Only the customer's funding links a sale.
    expect((await s.post(`/toman/orders/${o.id}/sync`, sarraf, { txHash: `0x${"01".repeat(32)}` })).statusCode).toBe(403);
    const linked = (await s.post(`/toman/orders/${o.id}/sync`, cust, { txHash: `0x${"01".repeat(32)}` })).json().order;
    expect(linked.state).toBe("funded");
    expect(linked.counts).toEqual({ parts: cv.parts.length, sent: 0, confirmed: 0 });

    // Each representative sees only its own parts, offered for 30 minutes, the customer's checked name, no address.
    const sv = (await s.get(`/toman/orders/${o.id}`, sarraf)).json();
    const idxOf = (rep: PrivateKeyAccount) => sv.parts.find((p: any) => p.representativeAddress === lo(rep))!.idx as number;
    const r2 = (await s.get(`/toman/orders/${o.id}`, shop2)).json();
    expect(r2.parts.length).toBe(1);
    expect(r2.parts[0]).toMatchObject({ offer: "offered", answerBy: T + 1800 });
    expect(r2.customer.checkedName).toMatchObject({ name: "Sara Karimi", by: { name: "Sarafi Golestan" } });
    expect(JSON.stringify(r2)).not.toMatch(ADDR);
    // Nobody else's part: a shop with no part sees no order.
    expect((await s.get(`/toman/orders/${o.id}`, other)).statusCode).toBe(404);

    // shop2 declines; the sarraf sees it to reassign; the server's new split gives it to shop3.
    const i2 = idxOf(shop2);
    expect((await s.post(`/toman/orders/${o.id}/parts/${i2}/answer`, shop2, { accept: false })).statusCode).toBe(200);
    expect((await s.get(`/toman/orders/${o.id}`, sarraf)).json().needsReassign).toEqual([i2]);
    // Nobody can be given the account to pay a declined part.
    expect((await s.get(`/toman/orders/${o.id}/parts/${i2}/pay-to`, shop2)).statusCode).toBe(404);
    const re = (await s.post(`/toman/orders/${o.id}/reassign`, sarraf, { idx: i2 })).json();
    expect(re.parts).toEqual([expect.objectContaining({ idx: i2, rep: lo(shop3), toman: "300000000" })]);
    expect(re.calls).toEqual([{ fn: "assignPayer", args: [String(f.id), String(i2), lo(shop3)] }]);
    s.setPart(f.id, i2, { payer: lo(shop3) });
    await s.post(`/toman/orders/${o.id}/sync`, sarraf, {});
    const r3 = (await s.get(`/toman/orders/${o.id}`, shop3)).json();
    expect(r3.parts).toEqual([expect.objectContaining({ idx: i2, offer: "offered", toman: "300000000" })]);
    expect((await s.get(`/toman/orders/${o.id}`, shop2)).statusCode).toBe(404);
    expect((await s.get(`/toman/orders/${o.id}`, sarraf)).json().needsReassign).toEqual([]);

    // Everyone accepts; the شبا is released to an accepted part's payer only.
    const all = (await s.get(`/toman/orders/${o.id}`, sarraf)).json().parts as any[];
    const repOf = (p: any) => [sarraf, branch, shop1, shop3].find((x) => lo(x) === p.representativeAddress)!;
    expect((await s.get(`/toman/orders/${o.id}/parts/${all[0].idx}/pay-to`, repOf(all[0]))).statusCode).toBe(404); // not accepted yet
    for (const p of all) expect((await s.post(`/toman/orders/${o.id}/parts/${p.idx}/answer`, repOf(p), { accept: true })).statusCode).toBe(200);
    const payTo = await s.get(`/toman/orders/${o.id}/parts/${all[0].idx}/pay-to`, repOf(all[0]));
    expect(payTo.json()).toMatchObject({ sheba: SHEBA, holder: "Sara Karimi", toman: all[0].toman, rial: String(BigInt(all[0].toman) * 10n) });
    expect(payTo.headers["cache-control"]).toBe("no-store");
    expect((await s.get(`/toman/orders/${o.id}/parts/${all[0].idx}/pay-to`, cust)).statusCode).toBe(404);
    expect((await s.get(`/toman/orders/${o.id}/parts/${all[0].idx}/pay-to`, shop3)).statusCode).toBe(404);

    // Every part but shop1's is paid: receipt + tracking code (each used once), marked sent.
    const i1 = idxOf(shop1);
    let k = 0;
    for (const p of all) {
      if (p.idx === i1) continue;
      const rc = await s.post(`/toman/orders/${o.id}/parts/${p.idx}/receipt`, repOf(p), { image: png(`r${p.idx}`), code: `۹۸۷۶${k++}`, codeLabel: "شماره مرجع" });
      expect(rc.statusCode).toBe(200);
      expect(rc.json()).toMatchObject({ dealId: String(f.id), partId: p.idx });
      s.setPart(f.id, p.idx, { state: "sent" });
      // As the escrow does when the part is marked sent.
      s.chain.used.add(rc.json().receiptHash).add(rc.json().codeHash);
    }
    // The same receipt image cannot pay another part.
    expect((await s.post(`/toman/orders/${o.id}/parts/${i1}/receipt`, shop1, { image: png(`r${all[0].idx}`), code: "55555", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
    // Not the payer: refused.
    expect((await s.post(`/toman/orders/${o.id}/parts/${i1}/receipt`, cust, { image: png("x"), code: "55555", codeLabel: "کد پیگیری" })).statusCode).toBe(403);
    const sent = (await s.post(`/toman/orders/${o.id}/sync`, cust, {})).json().order;
    expect(sent.counts).toMatchObject({ parts: all.length, sent: all.length - 1, confirmed: 0 });
    expect(sent.parts.find((p: any) => p.idx === all[0].idx).receipt).toMatchObject({ codeLabel: "شماره مرجع", code: "98760" });

    // The customer confirms each part as it arrives; shop1 never pays: after the finish time it goes back.
    for (const p of all) if (p.idx !== i1) s.setPart(f.id, p.idx, { state: "confirmed" });
    s.clock.t += f.finish + 1;
    s.setPart(f.id, i1, { state: "closed", toPayee: 0n });
    s.release(f.id);
    const done = (await s.post(`/toman/orders/${o.id}/sync`, cust, {})).json().order;
    expect(done.state).toBe("done");
    expect(done.counts).toMatchObject({ sent: all.length - 1, confirmed: all.length - 1 });
    const outcome = Object.fromEntries(done.parts.map((p: any) => [p.idx, p.outcome]));
    expect(outcome[i1]).toBe("returned");
    expect(Object.entries(outcome).filter(([i]) => Number(i) !== i1).every(([, v]) => v === "paid")).toBe(true);
    // Divided by what arrived: the sarraf got every paid part's hawala, the customer the rest.
    const paidUsdt = done.parts.filter((p: any) => p.outcome === "paid").reduce((x: bigint, p: any) => x + BigInt(p.usdt), 0n);
    const backUsdt = BigInt(done.parts.find((p: any) => p.idx === i1).usdt);
    expect(paidUsdt + backUsdt).toBe(10_000n * USDT);
    expect(backUsdt).toBe(usdtOfParts(10_000n * USDT, 2_900n * M, all.map((p) => BigInt(p.toman)))[all.findIndex((p) => p.idx === i1)]);

    // The ledgers: each paid part is the representative's "pay" (to sign by both); shop1's nothing.
    const l3 = (await s.get(`/toman/reps/${shop3.address}/ledger`, shop3)).json().entries;
    const out3 = l3.filter((e: any) => e.ref.startsWith("orderout:")).map((e: any) => [e.kind, e.amount]);
    expect(out3.slice(0, 2)).toEqual([
      ["pay", "300000000"],
      ["commission", "300000"],
    ]);
    expect(out3[2][0]).toBe("bank-fee");
    const fee3 = BigInt(out3[2][1]);
    expect((await s.get(`/toman/reps/${shop1.address}/ledger`, shop1)).json().entries.some((e: any) => e.ref.startsWith("orderout:"))).toBe(false);
    await s.signAll(shop3, shop3);
    await s.signAll(shop3, sarraf);
    const f3 = (await s.get("/toman/rep", shop3)).json().figures;
    expect(f3.held).toBe(String(400n * M - 300n * M - 300_000n - fee3));
    // shop1's toman is no longer reserved: it is ready to pay again.
    expect((await s.get("/toman/rep", shop1)).json().figures.readyToPay).toBe(String(300n * M));
  }, 30_000);

  it("the shortfall is said before any firm price; a part nobody accepts in 30 minutes is declined; a part nobody can take goes back to the customer", async () => {
    const s = setup();
    await s.nameCheck();
    await s.appoint(sarraf, "branch");
    await s.account(sarraf, "melli", "personal", 400n * M);
    await s.appoint(shop1, "shop");
    await s.account(shop1, "tejarat", "personal", 100n * M);
    const o = (await ask(s, 2_000n * USDT)).json().order; // 580,000,000 toman
    const plan = (await s.get(`/toman/orders/${o.id}/plan?rate=290000&days=1`, sarraf)).json();
    // 300 million today from the sarraf's one personal account, 100 more tomorrow, 100 from the shop.
    expect(plan.shortfall).toBe(String(80n * M));
    const q = await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "290000", workingDays: 1 });
    expect(q.statusCode).toBe(409);
    expect(q.json()).toMatchObject({ code: "shortfall", missing: "80000000" });
    expect((await s.get(`/toman/orders/${o.id}`, cust)).json().state).toBe("asking");
    // A smaller price is possible: a lower amount fits.
    await s.post(`/toman/orders/${o.id}/cancel`, cust, {});
    const o2 = (await ask(s, 1_000n * USDT)).json().order; // 290,000,000
    expect((await s.post(`/toman/orders/${o2.id}/quote`, sarraf, { rate: "290000", workingDays: 1 })).statusCode).toBe(201);
    const cv = (await s.get(`/toman/orders/${o2.id}`, cust)).json();
    const f = s.fund(cv, cv.fund, `0x${"02".repeat(32)}`);
    await s.post(`/toman/orders/${o2.id}/sync`, cust, { txHash: `0x${"02".repeat(32)}` });
    s.clock.t += 1801;
    const sv = (await s.get(`/toman/orders/${o2.id}`, sarraf)).json();
    expect(sv.parts.every((p: any) => p.offer === "declined")).toBe(true);
    expect(sv.needsReassign.length).toBe(sv.parts.length);
    // The sarraf's own part: nobody else can take it (the shop has 100 million); give it back to the customer.
    const big = sv.parts.find((p: any) => p.representativeAddress === lo(sarraf));
    const none = await s.post(`/toman/orders/${o2.id}/reassign`, sarraf, { idx: big.idx });
    expect(none.json()).toMatchObject({ code: "shortfall" });
    const back = (await s.post(`/toman/orders/${o2.id}/reassign`, sarraf, { idx: big.idx, giveBack: true })).json();
    expect(back.calls).toEqual([
      { fn: "assignPayer", args: [String(f.id), String(big.idx), ZERO] },
      { fn: "returnToOwner", args: [String(f.id), String(big.idx)] },
    ]);
    s.setPart(f.id, big.idx, { state: "closed", toPayee: 0n, payer: ZERO });
    const after = (await s.post(`/toman/orders/${o2.id}/sync`, sarraf, {})).json().order;
    expect(after.parts.find((p: any) => p.idx === big.idx).outcome).toBe("returned");
  }, 30_000);

  it("no large order while the customer's sarraf is not certified", async () => {
    const s = setup();
    await s.nameCheck();
    const ask = () => s.post("/toman/orders", cust, { direction: "sell", usdt: "1000000000", accounts: [{ sheba: SHEBA, holder: "Sara Karimi" }] });
    s.certified.clear();
    const r = await ask();
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe("sarraf-not-certified");
    expect((await s.get("/toman/order/terms", cust)).json().name).toEqual({ checked: true, void: false, sarrafNotCertified: true });
    s.certified.add(lo(sarraf));
    expect((await ask()).statusCode).toBe(201);
  });
});

describe("flow 4: a customer buys a large amount", () => {
  async function receivers(s: ReturnType<typeof setup>) {
    await s.appoint(branch, "branch", { receives: ["transfer"] });
    await s.appoint(shop1, "shop", { receives: ["transfer"] });
    const b = await s.account(branch, "mellat", "business", 0n, { sheba: sheba("012"), card: card("610433123456789"), holder: "Branch North" });
    const sh = await s.account(shop1, "tejarat", "business", 0n, { sheba: sheba("018"), holder: "Shop One" });
    return { b, sh };
  }

  it("pays several representatives' accounts over two days; each confirms from its bank; the numbers go only to the customer of that part", async () => {
    const s = setup();
    await s.nameCheck();
    const acc = await receivers(s);
    // The account number is kept encrypted.
    const raw = JSON.stringify(s.db.prepare("SELECT * FROM toman_rep_accounts").all());
    expect(raw).not.toContain(sheba("012"));
    expect(raw).not.toContain("Branch North");
    // 3,000 USDT at 292,000 = 876,000,000 toman, from the customer's شبا and card: 300 million a day from each.
    const r = await s.post("/toman/orders", cust, {
      direction: "buy",
      usdt: String(3_000n * USDT),
      accounts: [
        { sheba: SHEBA, holder: "Sara Karimi" },
        { card: card(), holder: "Sara Karimi" },
      ],
    });
    expect(r.statusCode).toBe(201);
    const o = r.json().order;
    const plan = (await s.get(`/toman/orders/${o.id}/plan?days=2`, sarraf)).json();
    expect(plan).toMatchObject({ rate: "292000", toman: "876000000", shortfall: "0", violations: [] });
    expect(new Set(plan.parts.map((p: any) => p.day)).size).toBe(2);
    const q = await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "292000", workingDays: 2 });
    expect(q.statusCode).toBe(201);
    // The sarraf funds it (the firm price is its hawala in the escrow): kind 2, the customer, one leg per receiver.
    const sv = q.json().order;
    expect(sv.fund.trancheId).toBe(BigInt(sarraf.address).toString());
    expect((await s.get(`/toman/orders/${o.id}`, cust)).json().fund).toBeUndefined();
    const f = s.fund(sv, sv.fund, `0x${"03".repeat(32)}`);
    expect(f.legs.every((l: any) => lo(l.payee) === ZERO)).toBe(true);
    expect((await s.post(`/toman/orders/${o.id}/sync`, cust, { txHash: `0x${"03".repeat(32)}` })).statusCode).toBe(403);
    expect((await s.post(`/toman/orders/${o.id}/sync`, sarraf, { txHash: `0x${"03".repeat(32)}` })).json().order.state).toBe("funded");

    const cv = (await s.get(`/toman/orders/${o.id}`, cust)).json();
    expect(JSON.stringify(cv)).not.toMatch(ADDR);
    const parts = cv.parts as any[];
    // The customer gets the account of each part to pay into; nobody else does.
    const p0 = parts[0];
    const to = (await s.get(`/toman/orders/${o.id}/parts/${p0.idx}/pay-to`, cust)).json();
    expect(to.holder).toMatch(/Branch North|Shop One/);
    expect(to.sheba ?? to.card).toBeTruthy();
    expect((await s.get(`/toman/orders/${o.id}/parts/${p0.idx}/pay-to`, branch)).statusCode).toBe(404);
    expect((await s.get(`/toman/orders/${o.id}/parts/${p0.idx}/pay-to`, shop1)).statusCode).toBe(404);
    expect((await s.get(`/toman/orders/${o.id}/parts/${p0.idx}/pay-to`, other)).statusCode).toBe(404);

    // The receiver sees who pays (the name the customer gave before paying) and the checked name.
    const recv = parts[0].representative.handle === "branch-north" ? branch : shop1;
    const rv = (await s.get(`/toman/orders/${o.id}`, recv)).json();
    expect(rv.parts[0].from).toMatchObject({ holder: "Sara Karimi" });
    expect(JSON.stringify(rv)).not.toMatch(ADDR);

    // Part 0: the customer's screenshot, marked sent; the representative checks its bank, ticks the name, confirms.
    expect((await s.post(`/toman/orders/${o.id}/parts/${p0.idx}/receipt`, cust, { image: png("b0"), code: "11112222", codeLabel: "کد پیگیری" })).statusCode).toBe(200);
    s.setPart(f.id, p0.idx, { state: "sent" });
    await s.post(`/toman/orders/${o.id}/sync`, cust, {});
    expect((await s.post(`/toman/orders/${o.id}/parts/${p0.idx}/received`, recv, { nameMatches: false })).json().code).toBe("name-not-matched");
    expect((await s.post(`/toman/orders/${o.id}/parts/${p0.idx}/received`, cust, { nameMatches: true })).statusCode).toBe(403);
    expect((await s.post(`/toman/orders/${o.id}/parts/${p0.idx}/received`, recv, { nameMatches: true })).json()).toMatchObject({ dealId: String(f.id), partId: p0.idx });
    s.setPart(f.id, p0.idx, { state: "confirmed" });
    await s.post(`/toman/orders/${o.id}/sync`, recv, {});
    // The representative's confirmation on chain is its word: the toman counts at once, unsigned.
    const fig = (await s.get("/toman/rep", recv)).json().figures;
    const c0 = BigInt(p0.toman);
    expect(fig.held).toBe(String(c0 - c0 / 1000n));
    expect(fig.unsigned).toBe(0);

    // The other parts: all paid but the last, which the customer never pays: back to the sarraf after the finish time.
    const rest = parts.slice(1);
    for (const [i, p] of rest.entries()) {
      if (i === rest.length - 1) continue;
      expect((await s.post(`/toman/orders/${o.id}/parts/${p.idx}/receipt`, cust, { image: png(`b${p.idx}`), code: `3333${p.idx}`, codeLabel: "شماره ارجاع" })).statusCode).toBe(200);
      s.setPart(f.id, p.idx, { state: "confirmed" });
    }
    s.clock.t += f.finish + 1;
    const last = rest[rest.length - 1] ?? null;
    if (last) s.setPart(f.id, last.idx, { state: "closed", toPayee: 0n });
    s.release(f.id);
    const done = (await s.post(`/toman/orders/${o.id}/sync`, cust, {})).json().order;
    expect(done.state).toBe("done");
    if (last) expect(done.parts.find((p: any) => p.idx === last.idx).outcome).toBe("returned");
  }, 30_000);

  it("a part whose representative let its three days pass is booked when it is paid out, not before, and the books say nobody confirmed it", async () => {
    const s = setup();
    await s.nameCheck();
    await receivers(s);
    const accounts = [{ sheba: SHEBA, holder: "Sara Karimi" }, { card: card(), holder: "Sara Karimi" }];
    const o = (await s.post("/toman/orders", cust, { direction: "buy", usdt: String(1_500n * USDT), accounts })).json().order;
    const sv = (await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "292000", workingDays: 1 })).json().order;
    const tx = `0x${"05".repeat(32)}`;
    const f = s.fund(sv, sv.fund, tx);
    const sync = async (body = {}) => (await s.post(`/toman/orders/${o.id}/sync`, sarraf, body)).json().order;
    const parts = (await sync({ txHash: tx })).parts as any[];
    expect(s.linked).toEqual([[f.id, parts.length]]);
    expect(parts.length).toBeGreaterThan(1);
    const books = async () => (await Promise.all([branch, shop1].map((r) => s.get(`/toman/reps/${r.address}/ledger`, sarraf)))).flatMap((r) => r.json().entries as any[]);

    s.setPart(f.id, 0, { state: "confirmed", bySilence: true });
    await sync();
    expect(await books()).toEqual([]); // "not received" still stops it
    // The others are confirmed by their representatives: booked at once, and now all is paid.
    for (const p of parts.slice(1)) s.setPart(f.id, p.idx, { state: "confirmed" });
    await sync();
    const word = (e: any) => [e.ref, e.kind, e.fact, e.unconfirmed];
    expect((await books()).filter((e) => e.kind === "receive").map(word)).toEqual(parts.slice(1).map((p) => [`orderin:${o.id}:${p.idx}`, "receive", true, false]));
    s.release(f.id);
    expect((await sync()).state).toBe("done");
    expect((await books()).filter((e) => e.ref === `orderin:${o.id}:0`).map(word)).toEqual([
      [`orderin:${o.id}:0`, "receive", true, true],
      [`orderin:${o.id}:0`, "commission", true, false],
    ]);
  });

  it("without a stored number an account cannot be paid into; too little room is a shortfall before the price", async () => {
    const s = setup();
    await s.nameCheck();
    await s.appoint(branch, "branch", { receives: ["transfer"] });
    await s.account(branch, "mellat", "personal", 0n); // no number
    const o = (await s.post("/toman/orders", cust, { direction: "buy", usdt: String(100n * USDT), accounts: [{ sheba: SHEBA, holder: "Sara Karimi" }] })).json().order;
    expect((await s.get(`/toman/orders/${o.id}/plan?days=1`, sarraf)).json().shortfall).toBe(String(29_200_000n));
    expect((await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "292000", workingDays: 1 })).json().code).toBe("shortfall");
    // A number needs its holder's name, and a valid شبا.
    expect((await s.post("/toman/rep/accounts", branch, { bank: "melli", kind: "personal", receives: true, pays: true, sheba: sheba("017") })).statusCode).toBe(400);
    expect((await s.post("/toman/rep/accounts", branch, { bank: "melli", kind: "personal", receives: true, pays: true, sheba: "IR000000000000000000000000", holder: "X" })).json().code).toBe("sheba-invalid");
  });
});

describe("what the reviewer found", () => {
  it("a long array is refused by its size, before its elements are checked", async () => {
    const s = setup();
    const long = Array(20_000).fill(0);
    expect((await s.post("/toman/orders", cust, { direction: "sell", usdt: "1", accounts: long })).statusCode).toBe(413);
    expect((await s.post("/toman/orders/x/quote", sarraf, { rate: "290000", workingDays: 1, parts: long })).statusCode).toBe(413);
  });

  /** A 2,000 USDT sale (580,000,000 toman) quoted across the sarraf and three shops. */
  async function quoted(s: ReturnType<typeof setup>, usdt = 2_000n * USDT) {
    await s.nameCheck();
    await sellers(s);
    const o = (await ask(s, usdt)).json().order;
    expect((await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "290000", workingDays: 3 })).statusCode).toBe(201);
    return (await s.get(`/toman/orders/${o.id}`, cust)).json();
  }

  it("a funding with a shorter lock than the promised finish time is not linked", async () => {
    const s = setup();
    const cv = await quoted(s);
    const tx = `0x${"0a".repeat(32)}`;
    s.fund(cv, cv.fund, tx);
    s.chain.funded.get(tx)![0]!.payBy = s.clock.t + 900; // the contract's shortest lock
    expect((await s.post(`/toman/orders/${cv.id}/sync`, cust, { txHash: tx })).json().code).toBe("not-linked");
  });

  it("a large sale funded and never reported is found in the escrow; one that lapsed first is given back", async () => {
    const s = setup();
    const a = await quoted(s);
    s.fund(a, a.fund, `0x${"d1".repeat(32)}`);
    await s.routes.syncSales();
    s.clock.t += 60;
    await s.routes.syncSales();
    expect((await s.get(`/toman/orders/${a.id}`, cust)).json()).toMatchObject({ state: "funded" });
    expect(s.linked).toHaveLength(1);

    const s2 = setup();
    const b = await quoted(s2);
    s2.clock.t += 16 * 60;
    expect((await s2.get(`/toman/orders/${b.id}`, cust)).json()).toMatchObject({ state: "expired", searching: true });
    s2.fund(b, b.fund, `0x${"d2".repeat(32)}`);
    await s2.routes.syncSales();
    s2.clock.t += 60;
    await s2.routes.syncSales();
    expect((await s2.get(`/toman/orders/${b.id}`, cust)).json()).toMatchObject({ state: "funded", late: true });
  });

  it("a large sale never reported is not taken for an old QR sale of the same amount at the same shop", async () => {
    for (const wait of [700, 3 * 86_400]) {
      const s = setup();
      await s.nameCheck();
      const acc = await sellers(s);
      await s.post("/toman/rep/self", shop1, { open: true });
      const code = (await s.get("/toman/rep/code", shop1)).json().code;
      const sale = (await s.post("/toman/sales", cust, { rep: code, usdt: "500000000", method: "pol", card: { sheba: SHEBA, holder: "Sara Karimi" } })).json().sale;
      expect(sale.state).toBe("accepted");
      s.clock.t += wait;
      await s.routes.syncSales();
      const o = (await ask(s, 500n * USDT)).json().order;
      const q = await s.post(`/toman/orders/${o.id}/quote`, sarraf, {
        rate: "290000",
        workingDays: 3,
        parts: [{ rep: lo(shop1), method: "pol", toman: "145000000", account: acc.shop1, customerAccount: "sheba", day: 0 }],
      });
      expect(q.statusCode, q.body).toBe(201);
      const mine = (await s.get(`/toman/orders/${o.id}`, cust)).json();
      s.fund(mine, mine.fund, `0x${"5a".repeat(32)}`);
      await s.routes.syncSales();
      s.clock.t += 61;
      await s.routes.syncSales();
      expect((await s.get(`/toman/orders/${o.id}`, cust)).json().state).toBe("funded");
      expect((await s.get(`/toman/sales/${sale.id}`, cust)).json().state).toBe("expired");
    }
  });

  it("a firm price is not changed once given", async () => {
    const s = setup();
    const cv = await quoted(s);
    expect((await s.post(`/toman/orders/${cv.id}/quote`, sarraf, { rate: "280000", workingDays: 3 })).json().code).toBe("quoted");
  });

  it("a funding after the price lapsed (or was declined) is linked only to give back: no account released, nothing reassigned", async () => {
    const s = setup();
    const cv = await quoted(s);
    s.clock.t += 16 * 60;
    expect((await s.get(`/toman/orders/${cv.id}`, cust)).json().state).toBe("expired");
    // The customer may now ask again: the lapsed order does not count toward the 7 days.
    const tx = `0x${"0b".repeat(32)}`;
    const f = s.fund(cv, cv.fund, tx);
    const o = (await s.post(`/toman/orders/${cv.id}/sync`, cust, { txHash: tx })).json().order;
    expect(o).toMatchObject({ state: "funded", late: true });
    const sv = (await s.get(`/toman/orders/${cv.id}`, sarraf)).json();
    expect(sv.parts.every((p: any) => p.offer === "declined")).toBe(true);
    const idx = sv.parts[0].idx;
    expect((await s.post(`/toman/orders/${cv.id}/parts/${idx}/answer`, shop1, { accept: true })).statusCode).not.toBe(200);
    expect((await s.post(`/toman/orders/${cv.id}/reassign`, sarraf, { idx })).json().code).toBe("late");
    const back = (await s.post(`/toman/orders/${cv.id}/reassign`, sarraf, { idx, giveBack: true })).json();
    expect(back.calls.map((c: any) => c.fn)).toEqual(["assignPayer", "returnToOwner"]);
    for (const p of sv.parts) s.setPart(f.id, p.idx, { state: "closed", toPayee: 0n, payer: ZERO });
    expect((await s.post(`/toman/orders/${cv.id}/sync`, cust, {})).json().order.state).toBe("returned");
    // Nothing was reserved for it meanwhile: the representatives' toman is all ready again.
    expect((await s.get("/toman/rep", shop1)).json().figures.reserved).toBe("0");
  });

  it("a part the sarraf moved on chain by itself is nobody's to pay or book", async () => {
    const s = setup();
    const cv = await quoted(s);
    const tx = `0x${"0c".repeat(32)}`;
    const f = s.fund(cv, cv.fund, tx);
    await s.post(`/toman/orders/${cv.id}/sync`, cust, { txHash: tx });
    const sv = (await s.get(`/toman/orders/${cv.id}`, sarraf)).json();
    const p = sv.parts[0];
    const rep = [sarraf, branch, shop1, shop2, shop3].find((x) => lo(x) === p.representativeAddress)!;
    const other = [shop1, shop2, shop3].find((x) => lo(x) !== p.representativeAddress)!;
    expect((await s.post(`/toman/orders/${cv.id}/parts/${p.idx}/answer`, rep, { accept: true })).statusCode).toBe(200);
    s.setPart(f.id, p.idx, { payer: lo(other) });
    await s.post(`/toman/orders/${cv.id}/sync`, sarraf, {});
    expect((await s.get(`/toman/orders/${cv.id}/parts/${p.idx}/pay-to`, rep)).statusCode).toBe(404);
    // Paid out on chain anyway: not booked to the representative the order had.
    s.setPart(f.id, p.idx, { state: "closed", paid: true, toPayee: p.usdt === "0" ? 0n : BigInt(p.usdt) });
    await s.post(`/toman/orders/${cv.id}/sync`, sarraf, {});
    const l = (await s.get(`/toman/reps/${rep.address}/ledger`, rep)).json().entries;
    expect(l.some((e: any) => e.ref.startsWith("orderout:"))).toBe(false);
  });

  it("a reassignment half sent is resumed with only what the escrow does not show, never another split", async () => {
    const s = setup();
    await s.nameCheck();
    await s.appoint(sarraf, "branch");
    await s.appoint(shop1, "shop");
    await s.appoint(shop2, "shop");
    await s.appoint(shop3, "shop");
    await s.account(sarraf, "melli", "business", 1_000n * M);
    await s.account(shop1, "tejarat", "personal", 100n * M);
    await s.account(shop2, "sepah", "personal", 100n * M);
    await s.account(shop3, "refah", "personal", 100n * M);
    const o = (await ask(s, 1_000n * USDT)).json().order; // 290,000,000: all the sarraf's own
    expect((await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: "290000", workingDays: 1 })).statusCode).toBe(201);
    const cv = (await s.get(`/toman/orders/${o.id}`, cust)).json();
    expect(cv.parts.length).toBe(1);
    const tx = `0x${"0d".repeat(32)}`;
    const f = s.fund(cv, cv.fund, tx);
    await s.post(`/toman/orders/${o.id}/sync`, cust, { txHash: tx });
    // The sarraf declines its own part: three shops split it.
    await s.post(`/toman/orders/${o.id}/parts/0/answer`, sarraf, { accept: false });
    const re = (await s.post(`/toman/orders/${o.id}/reassign`, sarraf, { idx: 0 })).json();
    expect(re.calls.map((c: any) => c.fn)).toEqual(["assignPayer", "splitPart", "splitPart", "assignPayer", "assignPayer", "assignPayer"]);
    // Only the unassign and the first split land.
    const ps = s.chain.parts.get(f.id)!;
    ps[0]!.payer = ZERO;
    const cut = BigInt(re.calls[1].args[2]);
    ps[0]!.amount -= cut;
    ps.push({ id: 1, state: "waiting", amount: cut, toPayee: 0n, paid: false, drawBlock: 0n, judge1: ZERO, payer: ZERO });
    expect((await s.post(`/toman/orders/${o.id}/sync`, sarraf, {})).json().order.state).toBe("funded");
    const again = (await s.post(`/toman/orders/${o.id}/reassign`, sarraf, { idx: 0 })).json();
    expect(again.resumed).toBe(true);
    expect(again.calls.map((c: any) => c.fn)).toEqual(["splitPart", "assignPayer", "assignPayer", "assignPayer"]);
  });

  it("another order's quote holds the representatives' toman on later days too", async () => {
    const s = setup();
    await s.nameCheck();
    await s.nameCheck(other, "Ali Rezaei");
    await s.appoint(shop1, "shop");
    await s.account(shop1, "tejarat", "personal", 400n * M);
    // 300 million today from the one personal account, 100 million on the next working day.
    const a = (await ask(s, (1_380n * USDT * 100n) / 100n)).json().order; // 400,200,000 toman
    const pa = (await s.get(`/toman/orders/${a.id}/plan?rate=290000&days=3`, sarraf)).json();
    expect(pa.shortfall).toBe("200000");
    const a2 = (await ask(s, 1_379n * USDT)).json();
    expect(a2.code).toBe("open-order");
    await s.post(`/toman/orders/${a.id}/cancel`, cust, {});
    const b = (await ask(s, 1_379n * USDT)).json().order; // 399,910,000
    expect((await s.post(`/toman/orders/${b.id}/quote`, sarraf, { rate: "290000", workingDays: 3 })).statusCode).toBe(201);
    // Another customer's order now finds nothing on any day.
    const c = (await s.post("/toman/orders", other, { direction: "sell", usdt: String(100n * USDT), accounts: [{ sheba: SHEBA, holder: "Ali Rezaei" }] })).json().order;
    expect((await s.get(`/toman/orders/${c.id}/plan?rate=290000&days=3`, sarraf)).json().shortfall).toBe("28910000"); // only the 90,000 the first quote left
  });

  it("the refs the app books for large orders cannot be proposed", async () => {
    const s = setup();
    await sellers(s);
    const r = await s.post(`/toman/reps/${shop1.address}/ledger`, shop1, { entries: [{ kind: "receive", amount: "1000", account: "x", method: "transfer", ref: "orderin:abc:0" }] });
    expect(r.statusCode).toBe(400);
  });
});

describe("large orders: nobody else's record bars the payer's receipt", () => {
  const CODE = { code: "998877665544", codeLabel: "کد پیگیری" };
  const both = async () => {
    const s = setup();
    await s.nameCheck();
    await s.nameCheck(other, "Reza Ahmadi");
    await s.appoint(shop1, "shop", { receives: ["transfer"] });
    await s.account(shop1, "tejarat", "business", 400n * M, { sheba: sheba("018"), holder: "Shop One" });
    await s.post("/toman/rep/self", shop1, { open: true });
    const mk = async (direction: "sell" | "buy", tx: string, c: PrivateKeyAccount = cust) => {
      const holder = c === cust ? "Sara Karimi" : "Reza Ahmadi";
      const o = (await s.post("/toman/orders", c, { direction, usdt: String(300n * USDT), accounts: [{ sheba: SHEBA, holder }] })).json().order;
      const q = await s.post(`/toman/orders/${o.id}/quote`, sarraf, { rate: direction === "sell" ? "290000" : "292000", workingDays: 3 });
      expect(q.statusCode, q.body).toBe(201);
      const who = direction === "sell" ? c : sarraf;
      const v = (await s.get(`/toman/orders/${o.id}`, who)).json();
      const f = s.fund(v, v.fund, tx);
      const d = s.chain.funded.get(tx)![0]!;
      d.customer = lo(c);
      if (direction === "sell") d.owner = lo(c);
      expect((await s.post(`/toman/orders/${o.id}/sync`, who, { txHash: tx })).json().order?.state).toBe("funded");
      const parts = (await s.get(`/toman/orders/${o.id}`, sarraf)).json().parts;
      if (direction === "sell") for (const p of parts) expect((await s.post(`/toman/orders/${o.id}/parts/${p.idx}/answer`, shop1, { accept: true })).statusCode).toBe(200);
      return { id: o.id as string, f, idx: parts[0].idx as number, n: parts.length as number };
    };
    const give = (o: { id: string; idx: number }, who: PrivateKeyAccount, img: string) => s.post(`/toman/orders/${o.id}/parts/${o.idx}/receipt`, who, { image: png(img), ...CODE });
    return { s, mk, give };
  };
  const [t1, t2] = [`0x${"01".repeat(32)}`, `0x${"02".repeat(32)}`];

  it("the shop typed the customer's number first, or a helper the shop's; the earlier record stays readable", async () => {
    for (const first of ["customer", "shop"] as const) {
      const { s, mk, give } = await both();
      const sell = await mk("sell", t1, first === "customer" ? cust : other);
      const buy = await mk("buy", t2, first === "customer" ? other : cust);
      const [x, y] = first === "customer" ? ([[buy, other], [sell, shop1]] as const) : ([[sell, shop1], [buy, cust]] as const);
      expect((await give(x[0], x[1], "fake")).statusCode).toBe(200);
      const r = await give(y[0], y[1], "real");
      expect(r.statusCode, r.body).toBe(200);
      // Given again by the first one, in turn: still no error of the unique columns.
      expect((await give(x[0], x[1], "fake")).statusCode).toBe(200);
      expect((await give(y[0], y[1], "real")).statusCode).toBe(200);
      expect(JSON.stringify((await s.get(`/toman/orders/${x[0].id}`, x[1])).json())).toContain(CODE.code);
    }
  });

  it("an order that ended unpaid gives its receipt back", async () => {
    const { s, mk, give } = await both();
    const a = await mk("buy", t1);
    expect((await give(a, cust, "R")).statusCode).toBe(200);
    s.clock.t += Number(a.f.finish) + 1;
    for (let i = 0; i < a.n; i++) s.setPart(a.f.id, i, { state: "closed", toPayee: 0n });
    expect((await s.post(`/toman/orders/${a.id}/sync`, cust, {})).json().order.state).toBe("returned");
    const c = await mk("buy", `0x${"03".repeat(32)}`);
    expect((await give(c, cust, "R")).statusCode).toBe(200);
  });
});
