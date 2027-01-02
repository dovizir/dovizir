// Flow 1, the QR sale at another sarraf's representative, over HTTP against a
// fake escrow: the decision table, the switch to the representative's
// sarraf's rate, linking only from the funding transaction's own events, the
// card released only to the paying side once the hawala is held, receipts and
// tracking codes used once, the ledger entries on the customer's confirmation
// (both sides then see the same balance), lapsed requests, and that members
// and shops never see an address.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { decodeAbiParameters, verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  tomanRepPayload,
} from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { loadDataKey } from "../src/toman-crypto.js";
import { registerTomanRoutes } from "../src/toman-routes.js";
import type { EscrowChain, FundedDeal, PartNow } from "../src/toman-escrow-chain.js";
import type { AnswerChain, AnswerEvent } from "../src/toman-answers.js";
import { codeHashOf, splitHawala } from "../src/toman-sales.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const ESCROW = "0x7777777777777777777777777777777777777777";
const key = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const sarrafA = key(1); // the customer's own sarraf
const sarrafB = key(2); // the representative's sarraf
const shop = key(3); // B's shop representative
const cust = key(4); // A's member
const lo = (a: PrivateKeyAccount | string) => (typeof a === "string" ? a : a.address).toLowerCase();
const T = 1_800_000_000;
const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const PNG = `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d494844520000006400000050", "hex"), Buffer.from("receipt-1")]).toString("base64")}`;
const PNG2 = `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d494844520000006400000050", "hex"), Buffer.from("receipt-2")]).toString("base64")}`;

/** A 16-digit card number with a valid Luhn check digit. */
function card(prefix = "603799123456789"): string {
  for (let d = 0; d < 10; d++) {
    const c = prefix + d;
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
const CARD = card();

function setup(answers?: AnswerChain) {
  const db = openDb(":memory:");
  const home = new Map<string, string>([
    [lo(shop), lo(sarrafB)],
    [lo(cust), lo(sarrafA)],
  ]);
  const clock = { t: T };
  const certified = new Set([lo(sarrafA), lo(sarrafB)]);
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024 });
  const dataKey = loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) });
  // The fake escrow: deals opened by "transactions", parts moved by the test.
  const chain = { funded: new Map<string, FundedDeal[]>(), parts: new Map<bigint, PartNow[]>(), used: new Set<string>(), next: 1n, opened: [] as { dealId: bigint; owner: string; amount: bigint; txHash: `0x${string}` }[], down: false, reads: 0 };
  const escrow: EscrowChain = {
    address: ESCROW,
    // The chain's clock runs 7 days ahead of the server's, and moves with it.
    fundedIn: async (h) => (chain.reads++, (chain.funded.get(h) ?? []).map((d) => ({ headTime: clock.t + 7 * 86_400, ...d }))),
    partsOf: async (id) => chain.parts.get(id)!.map((p) => ({ ...p })),
    evidenceUsed: async (h) => chain.used.has(h),
    floatOf: async () => 0n,
    floatSetIn: async () => [],
    floatDealsFrom: async (b: bigint) => ({ deals: [], next: b }),
    hawalaSent: async () => null,
    openedFrom: async (b: bigint) => {
      if (chain.down) throw new Error("rpc");
      return { deals: chain.opened.slice(Number(b)), next: BigInt(chain.opened.length), atHead: true };
    },
  };
  const linked: [bigint, number][] = [];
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
    sarrafName: (x) => (x === lo(sarrafA) ? "Sarafi Ferdowsi" : x === lo(sarrafB) ? "Sarafi Golestan" : null),
    handleOf: (x) => (x === lo(shop) ? "corner-shop" : x === lo(cust) ? "sara" : null),
    escrow,
    answers,
    onLinked: (...x) => void linked.push(x),
    now: () => clock.t,
  });
  const as = (who?: PrivateKeyAccount) => (who ? { "x-who": lo(who) } : {});
  const get = (url: string, who?: PrivateKeyAccount) => app.inject({ method: "GET", url, headers: as(who) });
  const post = (url: string, who: PrivateKeyAccount | undefined, payload: object) => app.inject({ method: "POST", url, headers: as(who), payload });
  const rate = (sarraf: PrivateKeyAccount, buyRial: string) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO indicative_rates (sarraf, fiat, buy_rate, sell_rate, min_usdt, max_usdt, effective_from, nonce, signature, updated_at)
         VALUES (?, 'IRR', ?, ?, '1', '1000', 0, 1, '0x', 0)`,
      )
      .run(lo(sarraf), buyRial, String(BigInt(buyRial) + 20_000n));

  let n = 0;
  const nameCheck = async (member: PrivateKeyAccount = cust, by: PrivateKeyAccount = sarrafA) => {
    const check = { sarraf: lo(by), member: lo(member), name: "Sara Karimi", method: "in-person" as const, issuedAt: clock.t - n++ };
    const signature = await by.signTypedData(
      buildNameCheckTypedData({ ...check, sarraf: by.address, member: member.address, issuedAt: BigInt(check.issuedAt) }, CHAIN, GUARD) as never,
    );
    return post("/toman/names", undefined, { check, signature });
  };
  const appoint = async (over: Record<string, unknown> = {}) => {
    const t = { kind: "shop" as const, ceiling: "500000000", workingAmount: "10000000", pays: ["card", "pol"] as ("card" | "pol")[], receives: [] as never[], commissionBps: 10, paused: false, ...over };
    const issuedAt = clock.t - n++;
    const signature = await sarrafB.signTypedData(
      buildTomanActionTypedData({ party: sarrafB.address, subject: lo(shop), action: "appoint", payload: tomanRepPayload(t as never), issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    return post("/toman/reps", sarrafB, { appoint: { sarraf: sarrafB.address, representative: lo(shop), ...t, issuedAt }, signature });
  };
  const signAll = async (who: PrivateKeyAccount) => {
    const l = (await get(`/toman/reps/${shop.address}/ledger`, who)).json();
    const side = who === shop ? "representative" : "sarraf";
    const hashes = l.entries.filter((e: any) => !e.signedBy[side]).map((e: any) => e.hash);
    if (!hashes.length) return;
    const issuedAt = clock.t - n++;
    const signature = await who.signTypedData(
      buildTomanLedgerSignTypedData({ party: who.address, representative: shop.address, entries: hashes, issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    const r = await post(`/toman/reps/${shop.address}/ledger/sign`, who, { hashes, issuedAt, signature });
    expect(r.statusCode).toBe(200);
  };
  /** B appoints the shop, which registers a paying account and records 8,700,000 toman handed over by B (both sign), and opens. */
  const ready = async (held = "8700000", over: Record<string, unknown> = {}) => {
    expect((await appoint(over)).statusCode).toBe(201);
    const acc = (await post("/toman/rep/accounts", shop, { bank: "melli", kind: "personal", receives: true, pays: true, hasCard: true, nickname: "main" })).json().account;
    if (held !== "0") {
      expect((await post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: held, account: acc.id, method: "transfer", ref: "from-sarraf" }] })).statusCode).toBe(201);
      await signAll(shop);
      await signAll(sarrafB);
    }
    expect((await post("/toman/rep/self", shop, { open: true })).statusCode).toBe(200);
    return { account: acc.id as string, code: (await get("/toman/rep/code", shop)).json().code as string };
  };
  /** The customer's funding transaction, as the escrow's events would show it. */
  const fund = (sale: any, tx = `0x${"ab".repeat(32)}`, tweak: (d: FundedDeal) => void = () => {}) => {
    const id = chain.next++;
    const parts = [
      ...(BigInt(sale.toSarrafUsdt) > 0n ? [{ amount: BigInt(sale.toSarrafUsdt), toWho: false }] : []),
      ...(BigInt(sale.toRepUsdt) > 0n ? [{ amount: BigInt(sale.toRepUsdt), toWho: true }] : []),
    ].map((p, i) => ({ id: i, who: lo(shop), ...p }));
    const d: FundedDeal = { dealId: id, owner: lo(cust), sarraf: lo(sarrafB), customer: lo(cust), trancheId: BigInt(sarrafA.address), amount: BigInt(sale.usdt), payBy: clock.t + 7 * 86_400 + 900, customerPays: false, floatRep: "0x0000000000000000000000000000000000000000", block: 10, blockTime: clock.t + 7 * 86_400, parts };
    tweak(d);
    chain.funded.set(tx, [d]);
    chain.opened.push({ dealId: id, owner: d.owner, amount: d.amount, txHash: tx as `0x${string}` });
    chain.parts.set(id, parts.map((p) => ({ id: p.id, state: "waiting", amount: p.amount, toPayee: 0n, paid: false, drawBlock: 0n, judge1: "0x0000000000000000000000000000000000000000" })));
    return { tx, id };
  };
  const setParts = (id: bigint, f: (p: PartNow) => Partial<PartNow>) => chain.parts.set(id, chain.parts.get(id)!.map((p) => ({ ...p, ...f(p) })));
  return { db, app, home, certified, clock, chain, linked, get, post, rate, nameCheck, appoint, ready, fund, setParts, signAll, routes };
}

const sell = (s: ReturnType<typeof setup>, code: string, usdt: string, over: object = {}, who: PrivateKeyAccount = cust) =>
  s.post("/toman/sales", who, { rep: `https://app.example/sell-toman?rep=${code}`, usdt, method: "card", card: { card: CARD, holder: "Sara Karimi" }, ...over });

describe("terms before the customer confirms", () => {
  it("own sarraf's rate, then the representative's sarraf's rate and most once scanned", async () => {
    const s = setup();
    s.rate(sarrafA, "2850000");
    s.rate(sarrafB, "2900000");
    const { code } = await s.ready();
    const own = (await s.get("/toman/sale/terms?method=card", cust)).json();
    expect(own).toMatchObject({ sarraf: { name: "Sarafi Ferdowsi" }, ownSarraf: true, representative: null, rate: "285000", name: { checked: false } });
    const there = (await s.get(`/toman/sale/terms?method=card&rep=${encodeURIComponent(`https://x/sell-toman?rep=${code}`)}`, cust)).json();
    // 15,000,000 toman a day per card / 290,000 = 51.72… USDT
    expect(there).toMatchObject({ sarraf: { name: "Sarafi Golestan" }, ownSarraf: false, representative: { handle: "corner-shop", kind: "shop", open: true }, rate: "290000", maxUsdt: "51724137", methodLimitToman: "15000000" });
    expect((await s.get("/toman/sale/terms?method=pol&rep=" + code, cust)).json().maxUsdt).toBe("689655172");
    expect((await s.get("/toman/sale/terms?rep=nope-nope-nope", cust)).statusCode).toBe(404);
    expect(JSON.stringify(there)).not.toMatch(ADDR);
  });
});

describe("the decision table", () => {
  it("no toman deal before the customer's own sarraf checked the name", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    const { code } = await s.ready();
    const r = await sell(s, code, "5000000");
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe("name-not-checked");
  });

  it("no toman deal for the customer of a sarraf that is not certified: it cannot check a name, and an earlier check waits", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    const { code } = await s.ready("20000000");
    const newSarraf = key(50);
    const friend = key(51);
    s.home.set(lo(friend), lo(newSarraf));
    const refused = await s.nameCheck(friend, newSarraf);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe("sarraf-not-certified");
    expect((await s.get("/toman/names/me", friend)).json()).toMatchObject({ checked: false, sarrafNotCertified: true });
    const terms = async () => (await s.get(`/toman/sale/terms?rep=${code}`, friend)).json().name;
    expect(await terms()).toEqual({ checked: false, void: false, sarrafNotCertified: true });
    expect((await sell(s, code, "5000000", {}, friend)).json().code).toBe("sarraf-not-certified");
    // Certified: the name can be checked, and the deal goes.
    s.certified.add(lo(newSarraf));
    expect((await sell(s, code, "5000000", {}, friend)).json().code).toBe("name-not-checked");
    expect((await s.nameCheck(friend, newSarraf)).statusCode).toBe(201);
    expect((await sell(s, code, "1000000", {}, friend)).statusCode).toBe(201);
    // Not certified any more: no new deal, until it is again.
    s.certified.delete(lo(newSarraf));
    const r = await sell(s, code, "1000000", {}, friend);
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe("sarraf-not-certified");
    expect(await terms()).toEqual({ checked: true, void: false, sarrafNotCertified: true });
  });

  it("enough sarraf toman and the first card payment today: accepted at once; the second the same day: the representative decides", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const r = await sell(s, code, "5000000");
    expect(r.statusCode).toBe(201);
    const sale = r.json().sale;
    expect(sale).toMatchObject({ state: "accepted", toman: "1450000", rate: "290000", fromOwnToman: "0", toSarrafUsdt: "5000000", toRepUsdt: "0" });
    // The funding call: kind 1, the deal's sarraf (B), the 15-minute window, one part paid by the shop to B.
    expect(sale.fund.escrow).toBe(ESCROW);
    const [kind, other, finish, legs] = decodeAbiParameters(
      [{ type: "uint8" }, { type: "address" }, { type: "uint256" }, { type: "tuple[]", components: [{ name: "amount", type: "uint256" }, { name: "who", type: "address" }, { name: "payee", type: "address" }] }],
      sale.fund.data,
    ) as any;
    expect([kind, other.toLowerCase(), finish]).toEqual([1, lo(sarrafB), 0n]);
    expect(legs.map((l: any) => [l.amount, l.who.toLowerCase(), l.payee.toLowerCase()])).toEqual([[5_000_000n, lo(shop), lo(sarrafB)]]);
    const second = (await sell(s, code, "5000000")).json().sale;
    expect(second).toMatchObject({ state: "asking", answerBy: T + 300 });
    // The representative sees the customer's checked name, by whom, and never an address.
    const repView = (await s.get(`/toman/sales/${second.id}`, shop)).json();
    expect(repView.customer).toMatchObject({ handle: "sara", checkedName: { name: "Sara Karimi", by: { name: "Sarafi Ferdowsi" } } });
    expect(JSON.stringify(repView)).not.toMatch(ADDR);
    expect(repView.fund).toBeUndefined();
    const ok = await s.post(`/toman/sales/${second.id}/answer`, shop, { accept: true });
    expect(ok.json().sale).toMatchObject({ state: "accepted", fundBy: T + 600 });
    // Only the representative answers.
    expect((await s.post(`/toman/sales/${second.id}/answer`, cust, { accept: true })).statusCode).toBe(403);
  });

  it("not enough, the shop offers its own: «ask the representative», and the hawala splits by who paid (50 USDT: 30 to the sarraf, 20 to the shop)", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("8700000");
    await s.post("/toman/rep/self", shop, { ownOffer: "10000000" });
    // 50 USDT at 290,000 = 14,500,000 toman: more than one card a day, so پل.
    const r = await sell(s, code, "50000000", { method: "pol", card: { sheba: "IR820540102680020817909002", holder: "Sara Karimi" } });
    expect(r.statusCode).toBe(201);
    const sale = r.json().sale;
    expect(sale).toMatchObject({ state: "asking", toman: "14500000", fromOwnToman: "5800000", toSarrafUsdt: "30000000", toRepUsdt: "20000000" });
    expect(splitHawala(50_000_000n, 14_500_000n, 8_700_000n)).toEqual({ toSarraf: 30_000_000n, toRep: 20_000_000n });
    // Rejected: nothing locked, and it does not count toward the customer's 7 days.
    await s.post(`/toman/sales/${sale.id}/answer`, shop, { accept: false });
    expect((await s.get(`/toman/sales/${sale.id}`, cust)).json().state).toBe("declined");
    expect((await s.get("/toman/rep", shop)).json().figures.reserved).toBe("0");
  });

  it("not enough and no own toman: refused with the most they could sell here; closed: refused", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("1450000");
    const r = await sell(s, code, "10000000");
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: "refused", mostUsdt: "5000000" });
    await s.post("/toman/rep/self", shop, { open: false });
    expect((await sell(s, code, "1000000")).json()).toMatchObject({ code: "closed" });
  });

  it("a request nobody answers ends after 5 minutes; an accepted one nobody funds after 10", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const first = (await sell(s, code, "1000000")).json().sale; // accepted (first card today)
    const asked = (await sell(s, code, "1000000")).json().sale;
    s.clock.t += 301;
    expect((await s.get(`/toman/sales/${asked.id}`, cust)).json().state).toBe("expired");
    expect((await s.post(`/toman/sales/${asked.id}/answer`, shop, { accept: true })).statusCode).toBe(409);
    s.clock.t += 300;
    const gone = (await s.get(`/toman/sales/${first.id}`, cust)).json();
    expect(gone.state).toBe("expired");
    expect(gone.fund).toBeUndefined();
    expect((await s.get("/toman/rep", shop)).json().figures.reserved).toBe("0");
  });
});

describe("escrow, card, receipt, confirmation, ledger", () => {
  it("a full sale: both sides end with the same balance", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    // No card before the hawala is held.
    expect((await s.get(`/toman/sales/${sale.id}/card`, shop)).statusCode).toBe(404);
    expect((await s.get(`/toman/deals/${sale.id}/card`, shop)).statusCode).toBe(404);

    // A transaction that opened a different deal does not link.
    const wrong = s.fund(sale, `0x${"cd".repeat(32)}`, (d) => (d.parts[0]!.who = lo(sarrafB)));
    expect((await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: wrong.tx })).statusCode).toBe(409);
    // Only the customer's funding links.
    const { tx, id } = s.fund(sale);
    expect((await s.post(`/toman/sales/${sale.id}/sync`, shop, { txHash: tx })).statusCode).toBe(403);
    const funded = (await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx })).json().sale;
    expect(funded).toMatchObject({ state: "funded", payBy: T + 900, escrow: { dealId: String(id), parts: [{ id: 0, usdt: "5000000", toRep: false, state: "waiting" }] } });
    expect(JSON.stringify(funded)).not.toMatch(ADDR);

    // The card: the paying representative and the sarraf; never back to the customer.
    expect((await s.get(`/toman/sales/${sale.id}/card`, shop)).json().card).toEqual({ card: CARD, holder: "Sara Karimi" });
    expect((await s.get(`/toman/sales/${sale.id}/card`, sarrafB)).statusCode).toBe(200);
    expect((await s.get(`/toman/sales/${sale.id}/card`, cust)).statusCode).toBe(404);
    expect((await s.get(`/toman/sales/${sale.id}/card`, sarrafA)).statusCode).toBe(404);

    // Receipt + tracking code (typed in Persian digits): the hashes the representative's markSent carries.
    expect((await s.post(`/toman/sales/${sale.id}/receipt`, shop, { image: "data:image/png;base64,AAAA", code: "123456", codeLabel: "کد پیگیری" })).statusCode).toBe(400);
    const rc = (await s.post(`/toman/sales/${sale.id}/receipt`, shop, { image: PNG, code: "۱۲۳ ۴۵۶", codeLabel: "کد پیگیری" })).json();
    expect(rc).toMatchObject({ dealId: String(id), partIds: [0] });
    expect(rc.codeHash).toBe(codeHashOf(loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) }), "123456"));
    expect(rc.codeHash).not.toBe(codeHashOf(loadDataKey({ TOMAN_DATA_KEY: "cd".repeat(32) }), "123456"));
    s.setParts(id, () => ({ state: "sent" }));
    const sent = (await s.post(`/toman/sales/${sale.id}/sync`, shop, {})).json().sale;
    expect(sent).toMatchObject({ state: "sent", receipt: { codeLabel: "کد پیگیری", code: "123456", hasImage: true } });
    const img = await s.get(`/toman/sales/${sale.id}/receipt`, cust);
    expect(img.headers["content-type"]).toBe("image/png");
    expect((await s.get(`/toman/sales/${sale.id}/receipt`, sarrafA)).statusCode).toBe(404);

    // "I received the toman": the escrow pays B; the payment, commission and bank fee go to the ledger.
    s.setParts(id, () => ({ state: "closed", paid: true, toPayee: 5_000_000n }));
    const done = (await s.post(`/toman/sales/${sale.id}/sync`, cust, {})).json().sale;
    expect(done.state).toBe("done");
    const l = (await s.get(`/toman/reps/${shop.address}/ledger`, sarrafB)).json();
    expect(l.entries.slice(-3).map((e: any) => [e.kind, e.amount, e.ref, e.proposedBy])).toEqual([
      ["pay", "1450000", `sale:${sale.id}`, "representative"],
      ["commission", "1450", `sale:${sale.id}`, "representative"],
      ["bank-fee", "1450", `sale:${sale.id}`, "representative"],
    ]);
    // A second sync adds nothing.
    await s.post(`/toman/sales/${sale.id}/sync`, cust, {});
    expect((await s.get(`/toman/reps/${shop.address}/ledger`, sarrafB)).json().entries).toHaveLength(4);
    await s.signAll(shop);
    await s.signAll(sarrafB);
    const repHeld = (await s.get("/toman/rep", shop)).json().figures;
    const deskHeld = (await s.get("/toman/reps", sarrafB)).json().representatives[0].figures;
    expect(repHeld.held).toBe(String(20_000_000 - 1_450_000 - 1_450 - 1_450));
    expect(deskHeld.held).toBe(repHeld.held);
    expect(repHeld.reserved).toBe("0");
    // Over: no card any more.
    expect((await s.get(`/toman/sales/${sale.id}/card`, shop)).statusCode).toBe(404);
  });

  it("a sale the customer never answered is booked with a note that nobody confirmed the toman", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    const { tx, id } = s.fund(sale);
    await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx });
    expect(s.linked).toEqual([[id, 1]]);
    s.setParts(id, () => ({ state: "closed", paid: true, bySilence: true, toPayee: 5_000_000n }));
    await s.routes.syncSales();
    const l = (await s.get(`/toman/reps/${shop.address}/ledger`, sarrafB)).json().entries.slice(-3);
    expect(l.map((e: any) => [e.kind, e.unconfirmed])).toEqual([["pay", true], ["commission", false], ["bank-fee", false]]);
  });

  it("one payment for two parts, and silence counted only one: the customer's own screen says which part still takes \"not received\"", async () => {
    const at = T + 60;
    const ev = (partId: number, kind: AnswerEvent["kind"]): AnswerEvent => ({ dealId: 1n, partId, kind, by: lo(shop), reason: 0, at });
    const s = setup({
      head: async () => ({ number: 1n, timestamp: T }),
      pausedUntil: async () => 0,
      part: async () => ({ state: "sent", amount: 1n, payer: lo(shop), confirmer: lo(cust), owner: lo(cust), since: at, due: at + 3 * 86_400, releases: true }),
      eventsFrom: async (from) => ({ events: from === 0n ? [ev(0, "sent"), ev(1, "sent"), ev(0, "silence")] : [], next: 1n }),
    });
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("8700000");
    await s.post("/toman/rep/self", shop, { ownOffer: "10000000" });
    const sale = (await sell(s, code, "50000000", { method: "pol", card: { sheba: "IR820540102680020817909002", holder: "Sara Karimi" } })).json().sale;
    await s.post(`/toman/sales/${sale.id}/answer`, shop, { accept: true });
    const { tx, id } = s.fund(sale);
    await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx });
    s.setParts(id, (p) => ({ state: p.id === 0 ? "confirmed" : "sent", bySilence: p.id === 0 }));
    await s.routes.syncSales();
    await s.routes.syncAnswers();
    const v = (await s.get(`/toman/sales/${sale.id}`, cust)).json();
    expect(v.escrow.parts.map((p: any) => [p.state, p.counted ?? false])).toEqual([["confirmed", true], ["sent", false]]);
    expect(v.silence).toEqual({ releaseAt: at + 3 * 86_400, onSilence: "release", paused: false }); // the part that still has time
  });

  it("the same receipt or tracking code is refused on another sale, and on chain", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const a = (await sell(s, code, "1000000")).json().sale;
    s.fund(a, `0x${"01".repeat(32)}`);
    await s.post(`/toman/sales/${a.id}/sync`, cust, { txHash: `0x${"01".repeat(32)}` });
    expect((await s.post(`/toman/sales/${a.id}/receipt`, shop, { image: PNG, code: "777888", codeLabel: "شماره مرجع" })).statusCode).toBe(200);
    // The same fingerprint retried (a cancelled markSent) may replace its own receipt.
    expect((await s.post(`/toman/sales/${a.id}/receipt`, shop, { image: PNG, code: "777888", codeLabel: "شماره مرجع" })).statusCode).toBe(200);
    const b = (await sell(s, code, "1000000")).json().sale;
    await s.post(`/toman/sales/${b.id}/answer`, shop, { accept: true });
    s.fund(b, `0x${"02".repeat(32)}`);
    await s.post(`/toman/sales/${b.id}/sync`, cust, { txHash: `0x${"02".repeat(32)}` });
    expect((await s.post(`/toman/sales/${b.id}/receipt`, shop, { image: PNG2, code: "777-888", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
    expect((await s.post(`/toman/sales/${b.id}/receipt`, shop, { image: PNG, code: "999000", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
    s.chain.used.add(codeHashOf(loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) }), "555444"));
    expect((await s.post(`/toman/sales/${b.id}/receipt`, shop, { image: PNG2, code: "555444", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
    // After the 15 minutes no receipt is taken.
    s.clock.t += 901;
    expect((await s.post(`/toman/sales/${b.id}/receipt`, shop, { image: PNG2, code: "123123", codeLabel: "کد پیگیری" })).json().code).toBe("too-late");
  });

  it("not paid in 15 minutes: the hawala goes back; the toman is no longer reserved and the deal does not count", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    const { tx, id } = s.fund(sale);
    await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx });
    expect((await s.get("/toman/rep", shop)).json().figures.reserved).toBe("1450000");
    s.setParts(id, () => ({ state: "closed", paid: false, toPayee: 0n }));
    await s.routes.syncSales();
    expect((await s.get(`/toman/sales/${sale.id}`, cust)).json().state).toBe("returned");
    expect((await s.get("/toman/rep", shop)).json().figures.reserved).toBe("0");
    expect((await s.get("/toman/sale/terms?rep=" + code, cust)).json().left7dUsdt).toBe("20000000000");
  });

  it("a late confirmation after the request lapsed is still linked and reserves again", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    s.clock.t += 601;
    expect((await s.get(`/toman/sales/${sale.id}`, cust)).json().state).toBe("expired");
    const { tx } = s.fund(sale);
    expect((await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx })).json().sale.state).toBe("funded");
    expect((await s.get("/toman/rep", shop)).json().figures.reserved).toBe("1450000");
  });

  it("a funding that was never reported is found in the escrow, before and after the request lapsed", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    const view = async (id: string) => (await s.get(`/toman/sales/${id}`, cust)).json();
    // A stranger's deal of the same size says nothing about this sale, and is not even read.
    s.fund(sale, `0x${"c1".repeat(32)}`, (d) => void (d.owner = lo(key(77))));
    await s.routes.syncSales();
    expect((await view(sale.id)).state).toBe("accepted");
    expect(s.chain.reads).toBe(0);
    const { id } = s.fund(sale, `0x${"c2".repeat(32)}`);
    // The app's own report comes first: for a minute the deal only waits.
    await s.routes.syncSales();
    expect((await view(sale.id)).state).toBe("accepted");
    s.clock.t += 60;
    await s.routes.syncSales();
    expect(await view(sale.id)).toMatchObject({ state: "funded", escrow: { dealId: String(id) } });
    expect(s.linked).toContainEqual([id, 1]);

    // The node was down while the next one was funded and ran out of time.
    s.clock.t += 86_400;
    const two = (await sell(s, code, "4000000")).json().sale;
    expect(two.state).toBe("accepted");
    s.clock.t += 500;
    s.fund(two, `0x${"c3".repeat(32)}`);
    s.chain.down = true;
    s.clock.t += 200;
    await s.routes.syncSales();
    // "Nothing was locked" is not said before the search has passed its time.
    expect(await view(two.id)).toMatchObject({ state: "expired", searching: true });
    s.chain.down = false;
    await s.routes.syncSales();
    expect((await view(two.id)).state).toBe("funded");

    // Nobody funded this one: once the search has passed its time, the app may say so.
    s.clock.t += 86_400;
    const three = (await sell(s, code, "3000000")).json().sale;
    s.clock.t += 601;
    expect(await view(three.id)).toMatchObject({ state: "expired", searching: true });
    s.clock.t += 360;
    await s.routes.syncSales();
    expect((await view(three.id)).searching).toBeUndefined();
  });

  it("two sales one deal fits: it waits for the app's report, and nobody is shown the wrong card", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("50000000");
    const two = async () => {
      const a = (await sell(s, code, "5000000")).json().sale;
      s.clock.t += 30;
      const b = (await sell(s, code, "5000000")).json().sale;
      if (b.state === "asking") await s.post(`/toman/sales/${b.id}/answer`, shop, { accept: true });
      s.clock.t += 30;
      return [a, b];
    };
    const view = async (id: string) => (await s.get(`/toman/sales/${id}`, cust)).json();
    const [a, b] = await two();
    const f = s.fund(a, `0x${"e1".repeat(32)}`);
    for (let i = 0; i < 3; i++) {
      s.clock.t += 61;
      await s.routes.syncSales();
    }
    expect([(await view(a.id)).state, (await view(b.id)).state]).toEqual(["accepted", "accepted"]);
    expect(s.chain.reads).toBe(1);
    expect((await s.post(`/toman/sales/${a.id}/sync`, cust, { txHash: f.tx })).json().sale.state).toBe("funded");
    expect((await view(b.id)).state).toBe("accepted");

    // Never reported: once its time to be paid has passed it is recorded, only to be given back.
    s.clock.t += 2 * 86_400;
    const [c, d] = await two();
    const g = s.fund(c, `0x${"e2".repeat(32)}`);
    await s.routes.syncSales();
    s.clock.t += 800;
    await s.routes.syncSales();
    expect(await view(c.id)).toMatchObject({ state: "expired", searching: true });
    s.clock.t += 101;
    await s.routes.syncSales();
    expect([(await view(c.id)).state, (await view(d.id)).state].sort()).toEqual(["expired", "returned"]);
    expect(s.routes.knownDeal(g.id)).toBe(true);
  });

  it("the search leaves other deals of that amount alone: a large order's lock, a sale long over", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("50000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    const long = s.fund(sale, `0x${"e3".repeat(32)}`, (d) => void (d.payBy = d.blockTime + 3 * 86_400));
    s.clock.t += 61;
    await s.routes.syncSales();
    s.clock.t += 86_400;
    const late = s.fund(sale, `0x${"e4".repeat(32)}`);
    await s.routes.syncSales();
    s.clock.t += 61;
    await s.routes.syncSales();
    expect((await s.get(`/toman/sales/${sale.id}`, cust)).json().state).toBe("expired");
    expect([s.routes.knownDeal(long.id), s.routes.knownDeal(late.id)]).toEqual([false, false]);
  });

  it("one person's many deals do not hold up another's: a few reads a pass, each deal read once", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("50000000");
    const sale = (await sell(s, code, "1000000")).json().sale;
    for (let i = 0; i < 9; i++) s.fund(sale, `0x${(i + 1).toString(16).padStart(64, "0")}`, (d) => void (d.parts[0]!.who = lo(key(77))));
    for (let i = 1; i <= 7; i++) {
      await s.routes.syncSales();
      expect(s.chain.reads).toBe(Math.min(9, 2 * i));
      s.clock.t += 61;
    }
  });

  it("a deal older than the request is not taken for its funding", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "5000000")).json().sale;
    s.fund(sale, `0x${"c4".repeat(32)}`, (d) => void (d.headTime = d.blockTime + 7_200));
    await s.routes.syncSales();
    s.clock.t += 61;
    await s.routes.syncSales();
    expect((await s.get(`/toman/sales/${sale.id}`, cust)).json().state).toBe("accepted");
  });

  it("a late confirmation is checked again: one that no longer fits is only given back", async () => {
    const SHEBA = { method: "pol", card: { sheba: "IR820540102680020817909002", holder: "Sara Karimi" } };
    /** Two accepted sales of 10,000 USDT (100,000,000 toman each) that lapsed; the shop holds toman for one. */
    const lapsed = async () => {
      const s = setup();
      s.rate(sarrafB, "100000");
      await s.nameCheck();
      const { code } = await s.ready("150000000");
      const sales: any[] = [];
      for (let i = 0; i < 2; i++) {
        sales.push((await sell(s, code, "10000000000", SHEBA)).json().sale);
        expect(sales[i].state).toBe("accepted");
        s.clock.t += 601;
        expect((await s.get(`/toman/sales/${sales[i].id}`, cust)).json().state).toBe("expired");
      }
      const late = (i: number) => {
        const { tx, id } = s.fund(sales[i], `0x${String(i + 1).repeat(64)}`);
        return { id, sync: () => s.post(`/toman/sales/${sales[i].id}/sync`, cust, { txHash: tx }) };
      };
      const reserved = async () => (await s.get("/toman/rep", shop)).json().figures.reserved;
      return { s, sales, late, reserved };
    };
    const refused = async (x: Awaited<ReturnType<typeof lapsed>>, i: number, reserved = "0") => {
      const { id, sync } = x.late(i);
      const r = await sync();
      expect(r.statusCode).toBe(409);
      expect(r.json().code).toBe("lapsed");
      // Nothing for the shop to pay or keep, but the keeper knows the deal and gives the hawala back.
      expect((await x.s.get(`/toman/sales/${x.sales[i].id}`, shop)).json().state).toBe("returned");
      expect((await x.s.get(`/toman/sales/${x.sales[i].id}/card`, shop)).statusCode).toBe(404);
      expect(await x.reserved()).toBe(reserved);
      expect(x.s.linked).toContainEqual([id, 1]);
      expect((await sync()).json().sale.state).toBe("returned");
    };

    // The sarraf's rate fell.
    const a = await lapsed();
    a.s.rate(sarrafB, "70000");
    await refused(a, 1);
    // The escrow is still followed: marked sent there anyway, the customer sees it and can answer; else it ends as given back.
    const sale = async () => (await a.s.get(`/toman/sales/${a.sales[1].id}`, cust)).json();
    await a.s.routes.syncSales();
    expect((await sale()).state).toBe("returned");
    const deal = BigInt((await sale()).escrow.dealId);
    a.s.setParts(deal, () => ({ state: "sent" }));
    await a.s.routes.syncSales();
    expect((await sale()).state).toBe("sent");
    a.s.setParts(deal, () => ({ state: "closed", paid: false, toPayee: 0n }));
    await a.s.routes.syncSales();
    expect(await sale()).toMatchObject({ state: "returned", escrow: { parts: [{ state: "closed" }] } });
    expect((await a.s.get("/toman/sale/terms", cust)).json().left7dUsdt).toBe("20000000000");
    // Weeks later, at the same rate.
    const b = await lapsed();
    b.s.clock.t += 20 * 86_400;
    await b.s.nameCheck();
    await refused(b, 1);
    // The shop closed.
    const c = await lapsed();
    await c.s.post("/toman/rep/self", shop, { open: false });
    await refused(c, 1);
    // The shop's toman covers one of the two.
    const e = await lapsed();
    expect((await e.late(0).sync()).json().sale.state).toBe("funded");
    await refused(e, 1, "100000000");
    // The customer's 7 days are used up meanwhile.
    const f = await lapsed();
    f.s.db.prepare("UPDATE toman_deals SET status = 'ended', usdt = '15000000000' WHERE id = ?").run(f.sales[0].id);
    await refused(f, 1);
  }, 60_000);
});

describe("review fixes: bank limits, automatic acceptance, late links", () => {
  const acct = async (s: ReturnType<typeof setup>) => (await s.get("/toman/rep", shop)).json().figures.accounts[0];

  it("the shop's own toman is paid from its account too: the WHOLE payment uses the account's limits, only the sarraf's part is debt", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("8700000");
    await s.post("/toman/rep/self", shop, { ownOffer: "10000000" });
    const before = BigInt((await acct(s)).canSendToday);
    const sale = (await sell(s, code, "50000000", { method: "pol", card: { sheba: "IR820540102680020817909002", holder: "Sara Karimi" } })).json().sale;
    expect(sale).toMatchObject({ state: "asking", toman: "14500000", fromOwnToman: "5800000" });
    // Planned already: two open sales cannot count on the same room.
    expect(BigInt((await acct(s)).canSendToday)).toBe(before - 14_500_000n);
    await s.post(`/toman/sales/${sale.id}/answer`, shop, { accept: true });
    const { tx, id } = s.fund(sale);
    await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx });
    s.setParts(id, () => ({ state: "sent" }));
    await s.post(`/toman/sales/${sale.id}/sync`, shop, {});
    expect(BigInt((await acct(s)).sentToday)).toBe(14_500_000n);
    s.setParts(id, () => ({ state: "closed", paid: true, toPayee: 1n }));
    expect((await s.post(`/toman/sales/${sale.id}/sync`, cust, {})).json().sale.state).toBe("done");
    const a = await acct(s);
    expect(BigInt(a.sentToday)).toBe(14_500_000n);
    expect(BigInt(a.sentThisMonth)).toBe(14_500_000n);
    expect(BigInt(a.canSendToday)).toBe(before - 14_500_000n);
    // The ledger has the sarraf's part only (and its commission): the own part is no debt and earns nothing.
    const l = (await s.get(`/toman/reps/${shop.address}/ledger`, sarrafB)).json();
    const mine = l.entries.filter((e: any) => e.ref === `sale:${sale.id}`);
    expect(mine.find((e: any) => e.kind === "pay").amount).toBe("8700000");
    expect(mine.find((e: any) => e.kind === "commission").amount).toBe("8700");
    expect(mine.some((e: any) => e.amount === "5800000")).toBe(false);
  });

  it("کارت به کارت is limited per card per day: a second card sale on the same account the same day gets only what is left", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("40000000");
    const a = (await sell(s, code, "34482758")).json().sale; // 9,999,999 toman, accepted at once
    expect(a.state).toBe("accepted");
    const b = await sell(s, code, "34482758");
    expect(b.statusCode).toBe(409);
    expect(b.json().code).toBe("refused");
    // 15,000,000 − 9,999,999 = 5,000,001 toman left on that card today.
    expect(b.json().mostUsdt).toBe("17241382");
  });

  it("an automatic acceptance the customer never confirmed gives the day's turn back", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const a = (await sell(s, code, "1000000")).json().sale;
    expect(a.state).toBe("accepted");
    s.clock.t += 601;
    expect((await s.get(`/toman/sales/${a.id}`, cust)).json().state).toBe("expired");
    expect((await sell(s, code, "1000000")).json().sale.state).toBe("accepted");
    // That one was confirmed (funded): the turn is used, the next one asks.
    const b = (await s.get("/toman/sales", cust)).json().sales.find((x: any) => x.state === "accepted");
    const { tx } = s.fund(b);
    await s.post(`/toman/sales/${b.id}/sync`, cust, { txHash: tx });
    expect((await sell(s, code, "1000000")).json().sale.state).toBe("asking");
  });

  it("a request that lapsed while the representative was still deciding cannot be linked late", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    await sell(s, code, "1000000"); // uses the automatic acceptance
    const asked = (await sell(s, code, "1000000")).json().sale;
    expect(asked.state).toBe("asking");
    s.clock.t += 301;
    const { tx } = s.fund(asked);
    const r = await s.post(`/toman/sales/${asked.id}/sync`, cust, { txHash: tx });
    expect(r.statusCode).toBe(409);
    expect((await s.get(`/toman/sales/${asked.id}`, shop)).json().state).toBe("expired");
  });

  it("a late link shows the representative only the time the escrow has left", async () => {
    const s = setup();
    s.rate(sarrafB, "2900000");
    await s.nameCheck();
    const { code } = await s.ready("20000000");
    const sale = (await sell(s, code, "1000000")).json().sale;
    // Funded on chain, but linked 5 minutes later by the chain's clock.
    const { tx } = s.fund(sale, undefined, (d) => (d.headTime = d.blockTime + 300));
    expect((await s.post(`/toman/sales/${sale.id}/sync`, cust, { txHash: tx })).json().sale.payBy).toBe(T + 600);
  });
});

describe("receipt images", () => {
  it("a small file declaring a huge picture is refused (a decompression bomb for the evidence PDF)", async () => {
    const { parseImage, imageSize } = await import("../src/toman-sales.js");
    const head = (w: number, h: number) => {
      const b = Buffer.from("89504e470d0a1a0a0000000d49484452000000000000000008020000", "hex");
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return b;
    };
    const url = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
    expect(imageSize("image/png", head(1200, 900))).toEqual({ w: 1200, h: 900 });
    expect(parseImage(url(head(1200, 900)))).not.toBeNull();
    expect(parseImage(url(head(30_000, 30_000)))).toBeNull();
    expect(parseImage(url(head(8000, 8000)))).toBeNull(); // 64 Mpx
    // A JPEG: SOI, an APP0 segment, then SOF0 with 600×400.
    const jpeg = Buffer.from("ffd8ffe000104a46494600010100000100010000ffc0001108019002580301220002110103110100", "hex");
    expect(imageSize("image/jpeg", jpeg)).toEqual({ w: 600, h: 400 });
  });
});

