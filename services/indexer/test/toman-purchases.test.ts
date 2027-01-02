// Flow 2 (a customer buys hawala at a representative, by کارتخوان, transfer or
// cash) and settling with the sarraf, over HTTP against a fake escrow: the
// checks before a request (name, float, receive room, ways, کارتخوان day and
// transfer limits, five پل a day), linking the representative's hold only from
// its own events, "Toman received" and "I paid" with their receipts, a transfer
// from another name sent back, the ledger on completion (commission, the
// کارتخوان fee, bank limits), a handover to the sarraf or another
// representative with its receipt, buying toman with hawala read on chain, and
// that members and shops never see an address.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { decodeFunctionData, verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  TOMAN_POS_RISKS_VERSION,
  tomanEscrowAbi,
  tomanRepPayload,
} from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { loadDataKey } from "../src/toman-crypto.js";
import { registerTomanRoutes } from "../src/toman-routes.js";
import type { EscrowChain, FundedDeal, PartNow } from "../src/toman-escrow-chain.js";
import { tomanToPay } from "../src/toman-purchases.js";
import { storeReceipt } from "../src/toman-sales.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const ESCROW = "0x7777777777777777777777777777777777777777";
const ZERO = "0x0000000000000000000000000000000000000000";
const key = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const sarraf = key(1);
const other = key(2); // another sarraf
const shop = key(3); // the sarraf's shop representative
const cust = key(4); // the sarraf's member
const custB = key(5); // the other sarraf's member
const shop2 = key(6); // a second representative of the sarraf
const lo = (a: PrivateKeyAccount | string) => (typeof a === "string" ? a : a.address).toLowerCase();
const T = 1_800_000_000;
const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const png = (tag: string) => `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d494844520000006400000050", "hex"), Buffer.from(tag)]).toString("base64")}`;
const M = 1_000_000n;

function setup() {
  const db = openDb(":memory:");
  const home = new Map<string, string>([
    [lo(shop), lo(sarraf)],
    [lo(shop2), lo(sarraf)],
    [lo(cust), lo(sarraf)],
    [lo(custB), lo(other)],
  ]);
  const clock = { t: T };
  const certified = new Set([lo(sarraf), lo(other)]);
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024 });
  const dataKey = loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) });
  const chain = {
    funded: new Map<string, FundedDeal[]>(),
    parts: new Map<bigint, PartNow[]>(),
    used: new Set<string>(),
    floats: new Map<string, bigint>(),
    floatSets: new Map<string, { sarraf: string; rep: string; trancheId: bigint; amount: bigint }[]>(),
    hawala: new Map<string, { from: string; to: string; amount: bigint; trancheId?: bigint; age?: number }>(),
    floatDeals: [] as Omit<FundedDeal, "parts" | "headTime">[],
    next: 1n,
  };
  const fk = (s: string, r: string, t: bigint) => `${s.toLowerCase()}|${r.toLowerCase()}|${t}`;
  const escrow: EscrowChain = {
    address: ESCROW,
    fundedIn: async (h) => chain.funded.get(h) ?? [],
    partsOf: async (id) => chain.parts.get(id)!.map((p) => ({ ...p })),
    evidenceUsed: async (h) => chain.used.has(h),
    floatOf: async (s, r, t) => chain.floats.get(fk(s, r, t)) ?? 0n,
    floatSetIn: async (h) => chain.floatSets.get(h) ?? [],
    hawalaSent: async (h, from, to) => {
      const x = chain.hawala.get(h.toLowerCase());
      if (!x) return null;
      const tr = x.trancheId ?? BigInt(sarraf.address);
      return x.from === from && x.to === to
        ? { amount: x.amount, trancheIds: [tr], byTranche: [{ trancheId: tr, amount: x.amount }], blockTime: 1000 - (x.age ?? 0), headTime: 1000 }
        : { amount: 0n, trancheIds: [], byTranche: [], blockTime: 1000, headTime: 1000 };
    },
    floatDealsFrom: async (b) => {
      const deals = chain.floatDeals.filter((x) => BigInt(x.block) >= b);
      return { deals, next: deals.length ? BigInt(Math.max(...deals.map((x) => x.block))) + 1n : b };
    },
  };
  const linked: [bigint, number][] = [];
  const toman = registerTomanRoutes(app, {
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
    sarrafName: (x) => (x === lo(sarraf) ? "Sarafi Golestan" : x === lo(other) ? "Sarafi Ferdowsi" : null),
    handleOf: (x) => (x === lo(shop) ? "corner-shop" : x === lo(shop2) ? "branch-two" : x === lo(cust) ? "sara" : x === lo(custB) ? "reza" : null),
    escrow,
    onLinked: (...x) => void linked.push(x),
    now: () => clock.t,
  });
  const as = (who?: PrivateKeyAccount) => (who ? { "x-who": lo(who) } : {});
  const get = (url: string, who?: PrivateKeyAccount) => app.inject({ method: "GET", url, headers: as(who) });
  const post = (url: string, who: PrivateKeyAccount | undefined, payload: object = {}) => app.inject({ method: "POST", url, headers: as(who), payload });
  // Buys at 290,000, sells at 292,000 (mid 291,000), stored in rial.
  db.prepare(
    `INSERT OR REPLACE INTO indicative_rates (sarraf, fiat, buy_rate, sell_rate, min_usdt, max_usdt, effective_from, nonce, signature, updated_at)
     VALUES (?, 'IRR', '2900000', '2920000', '1', '1000', 0, 1, '0x', 0)`,
  ).run(lo(sarraf));

  let n = 0;
  const nameCheck = async (member: PrivateKeyAccount = cust, by: PrivateKeyAccount = sarraf) => {
    const check = { sarraf: lo(by), member: lo(member), name: member === cust ? "Sara Karimi" : "Reza Ahmadi", method: "in-person" as const, issuedAt: clock.t - n++ };
    const signature = await by.signTypedData(
      buildNameCheckTypedData({ ...check, sarraf: by.address, member: member.address, issuedAt: BigInt(check.issuedAt) }, CHAIN, GUARD) as never,
    );
    expect((await post("/toman/names", undefined, { check, signature })).statusCode).toBe(201);
  };
  const appoint = async (over: Record<string, unknown> = {}, rep: PrivateKeyAccount = shop) => {
    const t = { kind: "shop" as const, ceiling: "500000000", workingAmount: "10000000", pays: ["card", "pol"], receives: ["pos", "transfer", "cash"], commissionBps: 10, paused: false, ...over };
    const issuedAt = clock.t - n++;
    const signature = await sarraf.signTypedData(
      buildTomanActionTypedData({ party: sarraf.address, subject: lo(rep), action: "appoint", payload: tomanRepPayload(t as never), issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    const r = await post("/toman/reps", sarraf, { appoint: { sarraf: sarraf.address, representative: lo(rep), ...t, issuedAt }, signature });
    expect(r.statusCode).toBe(201);
  };
  const acceptPos = async (rep: PrivateKeyAccount = shop) => {
    const issuedAt = clock.t - n++;
    const signature = await rep.signTypedData(
      buildTomanActionTypedData({ party: rep.address, subject: lo(rep), action: "accept-pos", payload: TOMAN_POS_RISKS_VERSION, issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    expect((await post("/toman/rep/accept-pos", rep, { issuedAt, signature })).statusCode).toBe(200);
  };
  const signAll = async (who: PrivateKeyAccount, rep: PrivateKeyAccount = shop) => {
    const l = (await get(`/toman/reps/${rep.address}/ledger`, who)).json();
    const sideOf = who === sarraf ? "sarraf" : "representative";
    const hashes = l.entries.filter((e: any) => !e.signedBy[sideOf]).map((e: any) => e.hash);
    if (!hashes.length) return;
    const issuedAt = clock.t - n++;
    const signature = await who.signTypedData(
      buildTomanLedgerSignTypedData({ party: who.address, representative: rep.address, entries: hashes, issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    expect((await post(`/toman/reps/${rep.address}/ledger/sign`, who, { hashes, issuedAt, signature })).statusCode).toBe(200);
  };
  const figures = async (rep: PrivateKeyAccount = shop) => (await get("/toman/rep", rep)).json().figures;
  /** The shop: appointed, one account (receives and pays), open, with `float` USDT of the sarraf's hawala set aside. */
  const ready = async (float = 100n * M, over: Record<string, unknown> = {}) => {
    await appoint(over);
    const acc = (await post("/toman/rep/accounts", shop, { bank: "melli", kind: "personal", receives: true, pays: true, hasCard: true, nickname: "main" })).json().account;
    expect((await post("/toman/rep/self", shop, { open: true })).statusCode).toBe(200);
    chain.floats.set(fk(lo(sarraf), lo(shop), BigInt(sarraf.address)), float);
    return { account: acc.id as string, code: (await get("/toman/rep/code", shop)).json().code as string };
  };
  const buy = (code: string, usdt: string, way = "cash", over: object = {}, who: PrivateKeyAccount = cust) =>
    post("/toman/purchases", who, { rep: `https://app.example/buy-toman?rep=${code}`, usdt, way, ...(way === "transfer" ? { transferBy: "card" } : {}), ...over });
  /** The representative's openFromFloat, as the escrow's events would show it. */
  const hold = (p: any, tx = `0x${(chain.next + 100n).toString(16).padStart(64, "0")}`, tweak: (d: FundedDeal) => void = () => {}) => {
    const id = chain.next++;
    const view = (p.hold ? p : null) as any;
    const args = view ? (decodeFunctionData({ abi: tomanEscrowAbi, data: view.hold.data }).args as unknown as any[]) : [sarraf.address, BigInt(sarraf.address), BigInt(p.usdt), cust.address, p.way === "cash"];
    const d: FundedDeal = {
      dealId: id,
      owner: lo(args[0]),
      sarraf: lo(args[0]),
      customer: lo(args[3]),
      trancheId: args[1],
      amount: args[2],
      payBy: clock.t + 900,
      customerPays: true,
      floatRep: lo(shop),
      cash: args[4],
      block: 10,
      blockTime: clock.t,
      parts: [{ id: 0, amount: args[2], who: lo(shop), toWho: false }],
    };
    tweak(d);
    chain.funded.set(tx, [d]);
    chain.parts.set(id, [{ id: 0, state: "waiting", amount: d.amount, toPayee: 0n, paid: false, drawBlock: 0n, judge1: ZERO }]);
    return { tx, id };
  };
  const setPart = (id: bigint, x: Partial<PartNow>) => chain.parts.set(id, chain.parts.get(id)!.map((p) => ({ ...p, ...x })));
  /** Request, hold, link: a purchase waiting for the toman. */
  const held = async (code: string, usdt: string, way = "cash", over: object = {}) => {
    const r = await buy(code, usdt, way, over);
    expect(r.statusCode).toBe(201);
    const id = r.json().purchase.id;
    const atShop = (await get(`/toman/purchases/${id}`, shop)).json();
    const h = hold(atShop);
    const l = await post(`/toman/purchases/${id}/sync`, shop, { txHash: h.tx });
    expect(l.statusCode).toBe(200);
    expect(l.json().purchase.state).toBe("held");
    return { id: id as string, deal: h.id };
  };
  return { toman, db, app, home, certified, clock, chain, linked, fk, get, post, nameCheck, appoint, acceptPos, signAll, figures, ready, buy, hold, setPart, held };
}

describe("before anything is asked", () => {
  it("terms: the sarraf's sell rate, the ways it takes, the most (limited by the hawala set aside)", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(30n * M);
    const t = (await s.get(`/toman/purchase/terms?way=cash&rep=${code}`, cust)).json();
    expect(t).toMatchObject({ sarraf: { name: "Sarafi Golestan" }, ownSarraf: true, representative: { handle: "corner-shop", open: true }, rate: "292000", maxUsdt: "30000000", floatUsdt: "30000000", name: { checked: true } });
    // کارتخوان is offered only once the representative accepted its two risks.
    expect(t.ways).toEqual(["transfer", "cash"]);
    await s.acceptPos();
    expect((await s.get(`/toman/purchase/terms?way=pos&rep=${code}`, cust)).json().ways).toEqual(["pos", "transfer", "cash"]);
    // By card: one کارت به کارت (15,000,000 a day) caps it; the float caps it first here.
    expect((await s.get(`/toman/purchase/terms?way=transfer&by=card&rep=${code}`, cust)).json().maxUsdt).toBe("30000000");
    s.chain.floats.set(s.fk(lo(sarraf), lo(shop), BigInt(sarraf.address)), 1000n * M);
    expect((await s.get(`/toman/purchase/terms?way=transfer&by=card&rep=${code}`, cust)).json().maxUsdt).toBe("51369863");
    expect(JSON.stringify(t)).not.toMatch(ADDR);
  });

  it("no purchase before the customer's own sarraf checked the name; none above the float; none of the sarraf's own hawala for another sarraf's member", async () => {
    const s = setup();
    const { code } = await s.ready(10n * M);
    expect((await s.buy(code, "5000000")).json().code).toBe("name-not-checked");
    await s.nameCheck();
    const r = await s.buy(code, "11000000");
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: "float", mostUsdt: "10000000" });
    // Another sarraf's member: the contract gives a sarraf's own hawala only to its members.
    await s.nameCheck(custB, other);
    const b = await s.buy(code, "1000000", "cash", {}, custB);
    expect(b.json()).toMatchObject({ code: "float", mostUsdt: "0" });
    // With another tranche set aside (remembered from the FloatSet event), it works.
    s.chain.floatSets.set(`0x${"cd".repeat(32)}`, [{ sarraf: lo(sarraf), rep: lo(shop), trancheId: BigInt(other.address), amount: 5n * M }]);
    expect((await s.post(`/toman/reps/${shop.address}/float/sync`, sarraf, { txHash: `0x${"cd".repeat(32)}` })).json()).toMatchObject({ ok: true, tranches: 1 });
    s.chain.floats.set(s.fk(lo(sarraf), lo(shop), BigInt(other.address)), 5n * M);
    const ok = await s.buy(code, "1000000", "cash", {}, custB);
    expect(ok.statusCode).toBe(201);
    const atShop = (await s.get(`/toman/purchases/${ok.json().purchase.id}`, shop)).json();
    expect(decodeFunctionData({ abi: tomanEscrowAbi, data: atShop.hold.data }).args[1]).toBe(BigInt(other.address));
    // Requests not held yet use up the float: two cannot be promised the same hawala.
    expect((await s.buy(code, "6000000")).statusCode).toBe(201);
    expect((await s.buy(code, "5000000")).json()).toMatchObject({ code: "float", mostUsdt: "4000000" });
  });

  it("no purchase for the customer of a sarraf that is not certified, at a shop or by a code to show", async () => {
    const s = setup();
    const { code } = await s.ready(100n * M);
    const newSarraf = key(50);
    const friend = key(51);
    s.home.set(lo(friend), lo(newSarraf));
    s.certified.add(lo(newSarraf));
    await s.nameCheck(friend, newSarraf);
    const shown = await s.post("/toman/purchases", friend, { usdt: "1000000", way: "cash" });
    expect(shown.statusCode).toBe(201);
    // The check stands, the certification does not.
    s.certified.delete(lo(newSarraf));
    for (const r of [
      await s.buy(code, "1000000", "transfer", {}, friend),
      await s.post("/toman/purchases", friend, { usdt: "1000000", way: "cash" }),
      // The code shown before is refused at the shop's scan.
      await s.post("/toman/purchases/claim", shop, { code: shown.json().purchase.pickup }),
    ]) {
      expect(r.statusCode, r.body).toBe(422);
      expect(r.json().code).toBe("sarraf-not-certified");
    }
    expect((await s.get(`/toman/purchase/terms?way=cash&rep=${code}`, friend)).json().name).toMatchObject({ sarrafNotCertified: true });
    // Another sarraf's customer at the same shop is not affected.
    await s.nameCheck();
    expect((await s.buy(code, "1000000")).statusCode).toBe(201);
  });

  it("the representative must be able to take the toman in: the ceiling, holding a day's sending, its ways", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(100n * M, { ceiling: "3000000", receives: ["cash"] });
    // 3,000,000 toman ceiling at 292,000: at most 10.27… USDT.
    const r = await s.buy(code, "11000000");
    expect(r.json()).toMatchObject({ code: "cannot-receive", mostUsdt: "10273972" });
    expect((await s.buy(code, "1000000", "transfer")).json().code).toBe("way-not-offered");
    expect((await s.buy(code, "1000000", "pos")).json().code).toBe("way-not-offered");
    // An open request counts against the room before its toman lands.
    expect((await s.buy(code, "10000000")).statusCode).toBe(201);
    expect((await s.buy(code, "1000000")).json()).toMatchObject({ code: "cannot-receive", mostUsdt: "273972" });
    // Closed: refused.
    await s.post("/toman/rep/self", shop, { open: false });
    expect((await s.buy(code, "100000")).json().code).toBe("closed");
  });

  it("کارتخوان: at most 400 million toman a customer a day; a transfer: one transfer's bank limit; five پل a day into one account", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(10_000n * M, { ceiling: "100000000000" });
    await s.acceptPos();
    // 15,000,000 a day by card: 51.369863 USDT at 292,000.
    expect((await s.buy(code, "52000000", "transfer")).json()).toMatchObject({ code: "transfer-limit", mostUsdt: "51369863" });
    // The holding a day's sending rule caps a personal account at 300,000,000 toman a day: a business account here.
    await s.post("/toman/rep/accounts", shop, { bank: "mellat", kind: "business", receives: true, pays: true });
    const big = await s.buy(code, "1300000000", "pos");
    expect(big.statusCode).toBe(201);
    expect(big.json().purchase.toman).toBe(tomanToPay(1_300_000_000n, 292_000n).toString());
    expect((await s.buy(code, "100000000", "pos")).json()).toMatchObject({ code: "pos-day" });
    // پل into one account: five a day, counting requests still open.
    for (let i = 0; i < 5; i++) {
      s.clock.t += 2;
      expect((await s.buy(code, "1000000", "transfer", { transferBy: "pol" })).statusCode).toBe(201);
    }
    // The sixth goes to the other receiving account; then none is left.
    for (let i = 0; i < 5; i++) {
      s.clock.t += 2;
      expect((await s.buy(code, "1000000", "transfer", { transferBy: "pol" })).statusCode).toBe(201);
    }
    expect((await s.buy(code, "1000000", "transfer", { transferBy: "pol" })).json().code).toBe("no-account");
  });
});

describe("cash, کارتخوان and transfer", () => {
  it("cash: the representative holds, says Toman received; the hawala goes to the customer and the debt rises by the toman", async () => {
    const s = setup();
    await s.nameCheck();
    const { code, account } = await s.ready();
    const r = await s.buy(code, "10000000");
    const p = r.json().purchase;
    expect(p).toMatchObject({ state: "requested", way: "cash", toman: "2920000", rate: "292000", representative: { handle: "corner-shop" }, sarraf: { name: "Sarafi Golestan" } });
    expect(JSON.stringify(p)).not.toMatch(ADDR);
    // The shop's app gets the hold call (openFromFloat for the sarraf's float); its screens show the checked name.
    const atShop = (await s.get(`/toman/purchases/${p.id}`, shop)).json();
    expect(atShop.customer).toMatchObject({ handle: "sara", checkedName: { name: "Sara Karimi", by: { name: "Sarafi Golestan" } } });
    const call = decodeFunctionData({ abi: tomanEscrowAbi, data: atShop.hold.data });
    expect(call.functionName).toBe("openFromFloat");
    expect((call.args as unknown as any[]).map((x) => (typeof x === "string" ? x.toLowerCase() : x))).toEqual([lo(sarraf), BigInt(sarraf.address), 10_000_000n, lo(cust), true]); // held as cash: silence never releases it
    const { hold, ...shown } = atShop;
    expect(JSON.stringify(shown)).not.toMatch(ADDR);
    // Only the representative links its hold, and only a transaction that held exactly this.
    const wrong = s.hold(atShop, `0x${"01".repeat(32)}`, (d) => (d.amount = 9n));
    expect((await s.post(`/toman/purchases/${p.id}/sync`, shop, { txHash: wrong.tx })).json().code).toBe("not-linked");
    const notCash = s.hold(atShop, `0x${"02".repeat(32)}`, (d) => (d.cash = false));
    expect((await s.post(`/toman/purchases/${p.id}/sync`, shop, { txHash: notCash.tx })).json().code).toBe("not-linked");
    const h = s.hold(atShop);
    expect((await s.post(`/toman/purchases/${p.id}/sync`, cust, { txHash: h.tx })).statusCode).toBe(403);
    const linked = (await s.post(`/toman/purchases/${p.id}/sync`, shop, { txHash: h.tx })).json().purchase;
    expect(linked).toMatchObject({ state: "held", payBy: T + 900 });
    // Cash: no name to compare, no receipt.
    const rec = await s.post(`/toman/purchases/${p.id}/received`, shop, {});
    expect(rec.json()).toEqual({ dealId: String(h.id), partId: 0 });
    expect((await s.post(`/toman/purchases/${p.id}/received`, cust, {})).statusCode).toBe(403);
    // The representative confirms on chain: the escrow pays the customer.
    s.setPart(h.id, { state: "closed", paid: true, toPayee: 10_000_000n });
    const done = (await s.post(`/toman/purchases/${p.id}/sync`, cust)).json().purchase;
    expect(done.state).toBe("done");
    const l = (await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json();
    expect(l.entries.map((e: any) => [e.kind, e.amount, e.method, e.account])).toEqual([
      ["receive", "2920000", "cash", account],
      ["commission", "2920", "cash", ""],
    ]);
    await s.signAll(shop);
    await s.signAll(sarraf);
    const f = await s.figures();
    expect(f.held).toBe(String(2_920_000 - 2_920));
    expect((await s.get("/toman/reps", sarraf)).json().representatives[0].figures.held).toBe(f.held);
    // Done once: a second sync adds nothing.
    await s.post(`/toman/purchases/${p.id}/sync`, shop);
    expect((await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json().entries).toHaveLength(2);
  });

  it("کارتخوان: the name on the card is ticked, the slip photographed or its number typed; the money is on its way until the next working day", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    await s.acceptPos();
    const { id, deal } = await s.held(code, "10000000", "pos");
    expect((await s.post(`/toman/purchases/${id}/received`, shop, { code: "123456" , codeLabel: "شماره مرجع" })).json().code).toBe("name-not-matched");
    expect((await s.post(`/toman/purchases/${id}/received`, shop, { nameMatches: true })).json().code).toBe("no-receipt");
    expect((await s.post(`/toman/purchases/${id}/received`, shop, { nameMatches: true, code: "۱۲۳۴۵۶", codeLabel: "شماره مرجع" })).statusCode).toBe(200);
    s.setPart(deal, { state: "closed", paid: true, toPayee: 10_000_000n });
    const p = (await s.post(`/toman/purchases/${id}/sync`, shop)).json().purchase;
    expect(p.receipts).toEqual([{ by: "representative", hasImage: false, codeLabel: "شماره مرجع", code: "123456" }]);
    const kinds = (await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json().entries.map((e: any) => [e.kind, e.amount, e.method]);
    // 0.1% commission, and the shop's 0.02% کارتخوان fee the sarraf repays.
    expect(kinds).toEqual([
      ["receive", "2920000", "pos"],
      ["commission", "2920", "pos"],
      ["bank-fee", "584", "pos"],
    ]);
    await s.signAll(shop);
    await s.signAll(sarraf);
    const f = await s.figures();
    expect([f.held, f.onItsWay]).toEqual([String(2_920_000 - 2_920 - 584), "2920000"]);
    // The same slip number cannot serve another payment.
    const again = await s.held(code, "1000000", "pos");
    expect((await s.post(`/toman/purchases/${again.id}/received`, shop, { nameMatches: true, code: "123456", codeLabel: "شماره مرجع" })).json().code).toBe("evidence-used");
  });

  it("transfer: the customer taps I paid with the screenshot (markSent); the representative confirms; the پل counts on the receiving account", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const { id, deal } = await s.held(code, "10000000", "transfer", { transferBy: "pol" });
    expect((await s.post(`/toman/purchases/${id}/paid`, cust, {})).json().code).toBe("no-receipt");
    const paid = await s.post(`/toman/purchases/${id}/paid`, cust, { image: png("t-1"), code: "998877", codeLabel: "کد پیگیری" });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({ dealId: String(deal), partId: 0 });
    expect(paid.json().receiptHash).toMatch(/^0x[0-9a-f]{64}$/);
    // A screenshot already used on chain is refused.
    s.chain.used.add(paid.json().receiptHash);
    expect((await s.post(`/toman/purchases/${id}/paid`, cust, { image: png("t-1"), code: "998877", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
    s.setPart(deal, { state: "sent" });
    const sent = (await s.post(`/toman/purchases/${id}/sync`, cust)).json().purchase;
    expect(sent).toMatchObject({ state: "sent", receipts: [{ by: "customer", hasImage: true, codeLabel: "کد پیگیری", code: "998877" }] });
    const img = await s.get(`/toman/purchases/${id}/receipt/customer`, shop);
    expect([img.statusCode, img.headers["content-type"]]).toEqual([200, "image/png"]);
    // Still waiting: the پل is counted on the account already.
    expect((await s.figures()).accounts[0]).toBeDefined();
    expect((await s.post(`/toman/purchases/${id}/received`, shop, {})).json().code).toBe("name-not-matched");
    expect((await s.post(`/toman/purchases/${id}/received`, shop, { nameMatches: true })).statusCode).toBe(200);
    s.setPart(deal, { state: "closed", paid: true, toPayee: 10_000_000n });
    expect((await s.post(`/toman/purchases/${id}/sync`, shop)).json().purchase.state).toBe("done");
    const e = (await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json().entries;
    expect(e.map((x: any) => [x.kind, x.method])).toEqual([
      ["receive", "pol"],
      ["commission", "pol"],
    ]);
  });

  it("a transfer from another name goes back: its receipt and کد پیگیری recorded, the payment out counted, nothing confirmed after", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const { id, deal } = await s.held(code, "10000000", "transfer");
    expect((await s.post(`/toman/purchases/${id}/sent-back`, cust, { code: "556677", codeLabel: "کد پیگیری" })).statusCode).toBe(403);
    // A number alone is not enough: the return's picture goes with it, for the customer and the judges.
    expect((await s.post(`/toman/purchases/${id}/sent-back`, shop, { code: "556677", codeLabel: "کد پیگیری" })).json().code).toBe("no-receipt");
    const back = await s.post(`/toman/purchases/${id}/sent-back`, shop, { image: png("return"), code: "556677", codeLabel: "کد پیگیری" });
    expect(back.statusCode).toBe(200);
    expect(back.json().purchase.sentBack).toMatchObject({ hasImage: true, code: "556677", codeLabel: "کد پیگیری" });
    expect((await s.get(`/toman/purchases/${id}/receipt/back`, cust)).statusCode).toBe(200);
    expect((await s.get(`/toman/purchases/${id}/receipt/back`, custB)).statusCode).toBe(404);
    expect((await s.post(`/toman/purchases/${id}/received`, shop, { nameMatches: true })).json().code).toBe("sent-back");
    // The returned 2,920,000 left the account today: it uses that account's (card) limit.
    expect((await s.figures()).accounts[0].sentToday).toBe("2920000");
    // The 15 minutes pass: the escrow gives the hawala back to the float.
    s.setPart(deal, { state: "closed", paid: false, toPayee: 0n });
    s.clock.t += 901;
    expect((await s.post(`/toman/purchases/${id}/sync`, cust)).json().purchase.state).toBe("expired");
    expect((await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json().entries).toHaveLength(0);
    // Only a transfer is sent back.
    const cash = await s.held(code, "1000000");
    expect((await s.post(`/toman/purchases/${cash.id}/sent-back`, shop, { code: "556678", codeLabel: "کد پیگیری" })).json().code).toBe("not-a-transfer");
  });

  it("a false return does not stop a customer who paid: I paid is taken, and the representative must answer", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const { id, deal } = await s.held(code, "10000000", "transfer");
    // It even writes the customer's own tracking number, which its bank shows.
    expect((await s.post(`/toman/purchases/${id}/sent-back`, shop, { image: png("made up"), code: "998877", codeLabel: "کد پیگیری" })).statusCode).toBe(200);
    const paid = await s.post(`/toman/purchases/${id}/paid`, cust, { image: png("real receipt"), code: "998877", codeLabel: "کد پیگیری" });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({ dealId: String(deal), partId: 0 });
    s.setPart(deal, { state: "sent" });
    const sent = (await s.post(`/toman/purchases/${id}/sync`, cust)).json().purchase;
    expect(sent).toMatchObject({ state: "sent", sentBack: { code: "998877" }, receipts: [{ by: "customer", hasImage: true, code: "998877" }] });
    // Paid again from the right account after a true return: the representative can confirm it.
    expect((await s.post(`/toman/purchases/${id}/received`, shop, { nameMatches: true })).statusCode).toBe(200);
    // Another purchase still cannot use that number.
    const next = await s.held(code, "10000000", "transfer");
    expect((await s.post(`/toman/purchases/${next.id}/paid`, cust, { code: "998877", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
  });
});

describe("requests that end without toman", () => {
  it("declined, cancelled, lapsed, given back; none counts toward the 7 days", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const a = (await s.buy(code, "1000000")).json().purchase;
    expect((await s.post(`/toman/purchases/${a.id}/answer`, shop, { accept: true })).statusCode).toBe(400);
    expect((await s.post(`/toman/purchases/${a.id}/answer`, shop, { accept: false })).json().purchase.state).toBe("declined");
    const b = (await s.buy(code, "1000000")).json().purchase;
    expect((await s.post(`/toman/purchases/${b.id}/cancel`, shop)).statusCode).toBe(403);
    expect((await s.post(`/toman/purchases/${b.id}/cancel`, cust)).json().purchase.state).toBe("cancelled");
    const c = (await s.buy(code, "1000000")).json().purchase;
    s.clock.t += 301;
    expect((await s.get(`/toman/purchases/${c.id}`, cust)).json().state).toBe("expired");
    const used = s.db.prepare("SELECT COUNT(*) AS n FROM toman_deals WHERE status <> 'cancelled'").get() as { n: number };
    expect(used.n).toBe(0);
    // Held, then the payer (the customer) gives way: returned.
    const d = await s.held(code, "1000000");
    expect((await s.post(`/toman/purchases/${d.id}/cancel`, cust)).statusCode).toBe(409);
    s.setPart(d.deal, { state: "closed", toPayee: 0n });
    expect((await s.post(`/toman/purchases/${d.id}/sync`, cust)).json().purchase.state).toBe("returned");
  });

  it("the customer's code: the representative scans it, every rule is checked then, and holds", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(5n * M);
    const r = await s.post("/toman/purchases", cust, { usdt: "1000000", way: "cash" });
    expect(r.statusCode).toBe(201);
    const p = r.json().purchase;
    expect(p).toMatchObject({ state: "requested", representative: null, sarraf: null });
    expect(p.pickup).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect((await s.post("/toman/purchases/claim", cust, { code: p.pickup })).statusCode).toBe(403);
    const claimed = await s.post("/toman/purchases/claim", shop, { code: `https://app.example/buy-toman?buy=${p.pickup}` });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json().purchase).toMatchObject({ state: "requested", toman: "292000", customer: { checkedName: { name: "Sara Karimi" } } });
    expect(claimed.json().purchase.hold.data).toMatch(/^0x/);
    expect((await s.get(`/toman/purchases/${p.id}`, cust)).json().pickup).toBeUndefined();
    expect((await s.post("/toman/purchases/claim", shop, { code: p.pickup })).statusCode).toBe(404);
    // Above the float when scanned: refused there, the code stays for another representative.
    const big = (await s.post("/toman/purchases", cust, { usdt: "6000000", way: "cash" })).json().purchase;
    expect((await s.post("/toman/purchases/claim", shop, { code: big.pickup })).json()).toMatchObject({ code: "float", mostUsdt: "4000000" });
    s.clock.t += 301;
    expect((await s.post("/toman/purchases/claim", shop, { code: big.pickup })).statusCode).toBe(409);
  });

  it("a representative late to settle takes no new toman in", async () => {
    const s = setup();
    await s.nameCheck();
    const { code, account } = await s.ready();
    await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "20000000", account, method: "transfer", ref: "from-sarraf" }] });
    await s.signAll(shop);
    await s.signAll(sarraf);
    expect((await s.post(`/toman/reps/${shop.address}/settle`, sarraf, { amount: "5000000" })).statusCode).toBe(201);
    s.clock.t += 5 * 86_400;
    expect((await s.buy(code, "1000000")).json().code).toBe("settle-overdue");
  });
});

describe("settling with the sarraf", () => {
  const handover = (s: ReturnType<typeof setup>, account: string, over: object = {}) =>
    s.post(`/toman/reps/${shop.address}/handovers`, shop, { amount: "5000000", account, method: "pol", to: "sarraf", image: png("h-1"), code: "444555", codeLabel: "کد پیگیری", ...over });

  it("send toman to the sarraf with the receipt: the debt falls when the sarraf confirms (and both sign)", async () => {
    const s = setup();
    const { account } = await s.ready();
    await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "20000000", account, method: "transfer", ref: "from-sarraf" }] });
    await s.signAll(shop);
    await s.signAll(sarraf);
    expect((await s.post(`/toman/reps/${shop.address}/settle`, sarraf, {})).json()).toMatchObject({ amount: "10000000" });
    expect((await handover(s, account, { amount: "30000000" })).json().code).toBe("above-held");
    expect((await handover(s, account, { image: "data:image/png;base64,AAAA" })).statusCode).toBe(400);
    const h = await handover(s, account);
    expect(h.statusCode).toBe(201);
    expect(h.json().entries[0]).toMatchObject({ kind: "handover-sent", amount: "5000000", method: "pol" });
    expect(JSON.stringify(h.json())).not.toMatch(ADDR);
    // The same receipt cannot serve twice.
    expect((await handover(s, account)).json().code).toBe("evidence-used");
    await s.signAll(shop);
    let f = await s.figures();
    expect(f.settle).toMatchObject({ progress: "5000000", confirmed: "0", state: "open" });
    // It used the account's limits at once.
    expect(f.accounts[0].sentToday).toBe("5000000");
    const list = (await s.get("/toman/handovers", sarraf)).json().handovers;
    expect(list[0]).toMatchObject({ role: "receiver", state: "sent", amount: "5000000", receipt: { code: "444555" }, to: { kind: "sarraf" } });
    expect((await s.get(`/toman/handovers/${list[0].id}/receipt`, sarraf)).statusCode).toBe(200);
    expect((await s.post(`/toman/handovers/${list[0].id}/confirm`, shop)).statusCode).toBe(403);
    const c = await s.post(`/toman/handovers/${list[0].id}/confirm`, sarraf);
    expect(c.json().entries[0]).toMatchObject({ kind: "handover-confirmed", amount: "5000000" });
    expect((await s.post(`/toman/handovers/${list[0].id}/confirm`, sarraf)).statusCode).toBe(409);
    await s.signAll(sarraf);
    await s.signAll(shop);
    f = await s.figures();
    expect([f.held, f.handingOver]).toEqual(["15000000", "0"]);
    expect(f.settle).toMatchObject({ progress: "5000000", confirmed: "5000000" });
    expect(JSON.stringify((await s.get("/toman/handovers", shop)).json())).not.toMatch(ADDR);
  });

  it("or to another representative of the sarraf, who then holds that toman", async () => {
    const s = setup();
    const { account } = await s.ready();
    await s.appoint({}, shop2);
    const acc2 = (await s.post("/toman/rep/accounts", shop2, { bank: "saman", kind: "personal", receives: true, pays: true })).json().account.id;
    await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "20000000", account, method: "transfer", ref: "from-sarraf" }] });
    await s.signAll(shop);
    await s.signAll(sarraf);
    const peers = (await s.get("/toman/rep/peers", shop)).json().peers;
    expect(peers).toEqual([{ code: expect.any(String), handle: "branch-two", kind: "shop" }]);
    const h = await handover(s, account, { to: { rep: peers[0].code } });
    expect(h.json().handover.to).toEqual({ kind: "representative", handle: "branch-two" });
    const id = h.json().handover.id;
    expect((await s.post(`/toman/handovers/${id}/confirm`, sarraf)).statusCode).toBe(403);
    expect((await s.post(`/toman/handovers/${id}/confirm`, shop2, {})).json().code).toBe("not-a-receiving-account");
    const c = await s.post(`/toman/handovers/${id}/confirm`, shop2, { account: acc2 });
    expect(c.json().ownEntries[0]).toMatchObject({ kind: "receive", amount: "5000000", method: "pol" });
    for (const w of [shop, sarraf]) await s.signAll(w);
    for (const w of [shop2, sarraf]) await s.signAll(w, shop2);
    expect((await s.figures()).held).toBe("15000000");
    expect((await s.figures(shop2)).held).toBe("5000000");
  });

  it("buy the toman with hawala at the mid rate: read on chain, the debt falls with the representative's signature alone", async () => {
    const s = setup();
    const { account } = await s.ready();
    await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "29100000", account, method: "transfer", ref: "from-sarraf" }] });
    await s.signAll(shop);
    await s.signAll(sarraf);
    expect((await s.post(`/toman/reps/${shop.address}/settle`, sarraf, {})).statusCode).toBe(201);
    const q = (await s.post(`/toman/reps/${shop.address}/hawala/quote`, shop, { amount: "29100000" })).json();
    // The design's example: 29,100,000 toman at 291,000 is 100 USDT.
    expect(q).toMatchObject({ amount: "29100000", usdt: "100000000", rate: "291000", sarraf: { name: "Sarafi Golestan" } });
    expect(JSON.stringify({ ...q, payTo: undefined })).not.toMatch(ADDR);
    expect((await s.post(`/toman/reps/${shop.address}/hawala/quote`, shop, { amount: "29100001" })).json().code).toBe("above-held");
    // A transaction that did not send hawala from the shop to its sarraf proves nothing.
    const quote = q.quote as string;
    s.chain.hawala.set(`0x${"e1".repeat(32)}`, { from: lo(cust), to: lo(sarraf), amount: 100n * M });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e1".repeat(32)}`, quote })).json().code).toBe("no-hawala");
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e2".repeat(32)}`, quote })).json().code).toBe("no-hawala");
    // A transfer made before the quote (an old cash-out to the sarraf, say) proves nothing.
    s.chain.hawala.set(`0x${"e4".repeat(32)}`, { from: lo(shop), to: lo(sarraf), amount: 100n * M, age: 3600 });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e4".repeat(32)}`, quote })).json().code).toBe("no-hawala");
    // Hawala of an issuer the sarraf does not take (not a certified sarraf's) clears nothing.
    s.chain.hawala.set(`0x${"e5".repeat(32)}`, { from: lo(shop), to: lo(sarraf), amount: 100n * M, trancheId: BigInt(cust.address) });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e5".repeat(32)}`, quote })).json().code).toBe("no-hawala");
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e3".repeat(32)}`, quote: "no-such-quote" })).json().code).toBe("no-quote");
    s.chain.hawala.set(`0x${"e3".repeat(32)}`, { from: lo(shop), to: lo(sarraf), amount: 100n * M });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, sarraf, { txHash: `0x${"e3".repeat(32)}`, quote })).statusCode).toBe(403);
    // The rate moves after the quote: the quote's rate holds.
    s.db.prepare("UPDATE indicative_rates SET buy_rate = '3900000', sell_rate = '3920000' WHERE sarraf = ?").run(lo(sarraf));
    const r = await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e3".repeat(32)}`, quote });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ toman: "29100000", usdt: "100000000", rate: "291000" });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"E3".repeat(32)}`, quote })).json().code).toBe("recorded");
    // One quote, one transfer.
    s.chain.hawala.set(`0x${"e6".repeat(32)}`, { from: lo(shop), to: lo(sarraf), amount: 100n * M });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${"e6".repeat(32)}`, quote })).json().code).toBe("recorded");
    await s.signAll(shop);
    const f = await s.figures();
    expect(f.held).toBe("0");
    expect(f.settle).toMatchObject({ state: "done", confirmed: "29100000" });
    const e = (await s.get(`/toman/reps/${shop.address}/ledger`, sarraf)).json().entries.at(-1);
    expect(e).toMatchObject({ kind: "buy-with-hawala", onChain: true, signedBy: { representative: true, sarraf: false } });
  });

  it("hawala that left within the quote's 15 minutes counts, however late it is reported; sent later it does not", async () => {
    const s = setup();
    await s.nameCheck();
    const { account } = await s.ready();
    await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "29100000", account, method: "transfer", ref: "from-sarraf" }] });
    await s.signAll(shop);
    await s.signAll(sarraf);
    expect((await s.post(`/toman/reps/${shop.address}/settle`, sarraf, {})).statusCode).toBe(201);
    const quote = (await s.post(`/toman/reps/${shop.address}/hawala/quote`, shop, { amount: "29100000" })).json().quote as string;
    const claim = (b: string) => s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: `0x${b.repeat(32)}`, quote });
    s.clock.t += 7_200;
    // Landed an hour ago: an hour after the quote.
    s.chain.hawala.set(`0x${"b1".repeat(32)}`, { from: lo(shop), to: lo(sarraf), amount: 100n * M, age: 3_600 });
    expect((await claim("b1")).json().code).toBe("quote-ended");
    // Landed ten minutes after the quote.
    s.chain.hawala.set(`0x${"b2".repeat(32)}`, { from: lo(shop), to: lo(sarraf), amount: 100n * M, age: 6_600 });
    expect((await claim("b2")).statusCode).toBe(201);
    // The answer was lost: asked again, the server says that it has it.
    expect((await claim("b2")).json()).toMatchObject({ code: "recorded", reported: true });
    expect((await claim("b1")).json().reported).toBeUndefined();
  });

  it("the float: the shop sees how much is set aside, the sarraf by tranche", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(20n * M);
    await s.buy(code, "5000000");
    const mine = (await s.get(`/toman/reps/${shop.address}/float`, shop)).json();
    expect(mine).toEqual({ usdt: "20000000", promised: "5000000" });
    const desk = (await s.get(`/toman/reps/${shop.address}/float`, sarraf)).json();
    expect(desk.tranches).toEqual([{ trancheId: BigInt(sarraf.address).toString(), usdt: "20000000", promised: "5000000" }]);
    expect((await s.get(`/toman/reps/${shop.address}/float`, cust)).statusCode).toBe(403);
    expect((await s.post(`/toman/reps/${shop.address}/float/sync`, shop, { txHash: `0x${"aa".repeat(32)}` })).statusCode).toBe(403);
  });
});

describe("what the reviewer found", () => {
  it("a purchase the representative confirmed counts with no signature: withholding one does not keep the debt off the books", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(100n * M, { ceiling: "3000000" });
    const { id, deal } = await s.held(code, "10000000");
    await s.post(`/toman/purchases/${id}/received`, shop, {});
    s.setPart(deal, { state: "closed", paid: true, toPayee: 10_000_000n });
    expect((await s.post(`/toman/purchases/${id}/sync`, shop)).json().purchase.state).toBe("done");
    // Nobody signed.
    const f = await s.figures();
    expect(f.held).toBe(String(2_920_000 - 2_920));
    const l = (await s.get(`/toman/reps/${shop.address}/ledger`, sarraf)).json().entries;
    expect(l.every((e: any) => e.fact === true)).toBe(true);
    expect(l.some((e: any) => e.unconfirmed)).toBe(false);
    // The ceiling (3,000,000) sees it: only 82,920 toman of room left.
    expect((await s.buy(code, "1000000")).json()).toMatchObject({ code: "cannot-receive" });
  });

  it("one it let pass its three days counts the same, and the books say nobody confirmed the toman", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(100n * M, { ceiling: "3000000" });
    const { id, deal } = await s.held(code, "10000000");
    expect(s.linked).toEqual([[deal, 1]]);
    s.setPart(deal, { state: "closed", paid: true, bySilence: true, toPayee: 10_000_000n });
    expect((await s.post(`/toman/purchases/${id}/sync`, shop)).json().purchase.state).toBe("done");
    expect((await s.figures()).held).toBe(String(2_920_000 - 2_920));
    for (const who of [sarraf, shop]) {
      const l = (await s.get(`/toman/reps/${shop.address}/ledger`, who)).json().entries;
      expect(l.map((e: any) => [e.kind, e.fact, e.unconfirmed])).toEqual([["receive", true, true], ["commission", true, false]]);
    }
  });

  it("a hold nobody asked for (openFromFloat on chain without a request) is recorded, and booked when paid", async () => {
    const s = setup();
    await s.nameCheck();
    await s.ready(100n * M);
    s.chain.floatDeals.push({
      dealId: 77n, owner: lo(sarraf), sarraf: lo(sarraf), customer: lo(custB), trancheId: BigInt(sarraf.address), amount: 20n * M,
      payBy: T + 900, customerPays: true, floatRep: lo(shop), block: 50, blockTime: T,
    });
    s.chain.parts.set(77n, [{ id: 0, state: "waiting", amount: 20n * M, toPayee: 0n, paid: false, drawBlock: 0n, judge1: ZERO }]);
    await s.toman.syncSales();
    expect(s.linked).toEqual([[77n, 1]]);
    const list = (await s.get("/toman/purchases", shop)).json().purchases;
    expect(list[0]).toMatchObject({ state: "held", usdt: "20000000", toman: "5840000", unrequested: true });
    // It counts against the room and the float like any held purchase; paid: booked as a fact.
    s.setPart(77n, { state: "closed", paid: true, toPayee: 20n * M });
    await s.toman.syncSales();
    expect((await s.figures()).held).toBe(String(5_840_000 - 5_840));
    // The scan does not record it twice.
    await s.toman.syncSales();
    expect((await s.get("/toman/purchases", shop)).json().purchases).toHaveLength(1);
    // A request that links its own hold takes over the server's record.
    const r = (await s.buy((await s.get("/toman/rep/code", shop)).json().code, "1000000")).json().purchase;
    s.chain.floatDeals.push({
      dealId: 78n, owner: lo(sarraf), sarraf: lo(sarraf), customer: lo(cust), trancheId: BigInt(sarraf.address), amount: 1n * M,
      payBy: T + 900, customerPays: true, floatRep: lo(shop), block: 51, blockTime: T,
    });
    s.chain.parts.set(78n, [{ id: 0, state: "waiting", amount: 1n * M, toPayee: 0n, paid: false, drawBlock: 0n, judge1: ZERO }]);
    await s.toman.syncSales();
    const tx = `0x${"78".repeat(32)}`;
    s.chain.funded.set(tx, [{ ...s.chain.floatDeals[1]!, parts: [{ id: 0, amount: 1n * M, who: lo(shop), toWho: false }] }]);
    expect((await s.post(`/toman/purchases/${r.id}/sync`, shop, { txHash: tx })).json().purchase).toMatchObject({ state: "held", id: r.id });
    expect((await s.get("/toman/purchases", shop)).json().purchases.filter((x: any) => x.unrequested)).toHaveLength(1);
  });

  it("a stored rate that is not a number counts as none, and the scan records every sarraf's holds", async () => {
    const s = setup();
    await s.nameCheck();
    await s.ready(100n * M);
    await s.appoint({}, shop2);
    s.db.prepare("UPDATE toman_reps SET sarraf = ? WHERE rep = ?").run(lo(other), lo(shop2));
    s.db.prepare(
      `INSERT INTO indicative_rates (sarraf, fiat, buy_rate, sell_rate, min_usdt, max_usdt, effective_from, nonce, signature, updated_at)
       VALUES (?, 'IRR', '2,900,000', '2,920,000', '1', '1000', 0, 1, '0x', 0)`,
    ).run(lo(other));
    for (const [dealId, by, rep, block] of [[81n, other, shop2, 50], [82n, sarraf, shop, 51]] as const) {
      s.chain.floatDeals.push({
        dealId, owner: lo(by), sarraf: lo(by), customer: lo(cust), trancheId: BigInt(by.address), amount: 20n * M,
        payBy: T + 900, customerPays: true, floatRep: lo(rep), block, blockTime: T,
      });
      s.chain.parts.set(dealId, [{ id: 0, state: "waiting", amount: 20n * M, toPayee: 0n, paid: false, drawBlock: 0n, judge1: ZERO }]);
    }
    await s.toman.syncSales();
    expect(s.linked).toEqual([[81n, 1], [82n, 1]]);
    expect((await s.get("/toman/purchases", shop)).json().purchases[0]).toMatchObject({ state: "held", toman: "5840000", unrequested: true });
    // The screens that read the rate answer as if there were none.
    expect((await s.get("/toman/purchase/terms", custB)).statusCode).toBe(200);
    expect((await s.get("/toman/sale/terms", custB)).statusCode).toBe(200);
    s.db.prepare("UPDATE indicative_rates SET buy_rate = 'x', sell_rate = '0x2c8e40' WHERE sarraf = ?").run(lo(sarraf));
    const q = await s.post(`/toman/reps/${shop.address}/hawala/quote`, shop, { amount: "1" });
    expect([q.statusCode, q.json().code]).toEqual([409, "no-rate"]);
  });

  it("a hold landing after the request lapsed is checked again", async () => {
    const s = setup();
    await s.nameCheck();
    await s.nameCheck(custB, other);
    const { code } = await s.ready(10n * M);
    const a = (await s.buy(code, "10000000")).json().purchase;
    const atShop = (await s.get(`/toman/purchases/${a.id}`, shop)).json();
    s.clock.t += 301;
    expect((await s.get(`/toman/purchases/${a.id}`, cust)).json().state).toBe("expired");
    // Meanwhile the shop closed: the late hold is not linked.
    await s.post("/toman/rep/self", shop, { open: false });
    const h = s.hold(atShop);
    expect((await s.post(`/toman/purchases/${a.id}/sync`, shop, { txHash: h.tx })).json().code).toBe("lapsed");
    await s.post("/toman/rep/self", shop, { open: true });
    expect((await s.post(`/toman/purchases/${a.id}/sync`, shop, { txHash: h.tx })).json().purchase.state).toBe("held");
  });

  it("a late link that is refused keeps the server's record of the hold, so its toman is still booked", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready(100n * M);
    const a = (await s.buy(code, "50000000")).json().purchase;
    s.clock.t += 301;
    expect((await s.get(`/toman/purchases/${a.id}`, cust)).json().state).toBe("expired");
    // The hold lands late and the scan records it before the shop links it.
    const h = s.hold({ usdt: "50000000", way: "cash" });
    const { parts: _, ...deal } = s.chain.funded.get(h.tx)![0]!;
    s.chain.floatDeals.push(deal);
    await s.toman.syncSales();
    const unrequested = async () => (await s.get("/toman/purchases", sarraf)).json().purchases.filter((x: any) => x.unrequested);
    expect(await unrequested()).toHaveLength(1);
    await s.post("/toman/rep/self", shop, { open: false });
    expect((await s.post(`/toman/purchases/${a.id}/sync`, shop, { txHash: h.tx })).json().code).toBe("lapsed");
    expect(await unrequested()).toMatchObject([{ state: "held", usdt: "50000000" }]);
    expect((await s.get(`/toman/purchases/${a.id}`, cust)).json().state).toBe("expired");
    s.setPart(h.id, { state: "closed", paid: true, toPayee: 50n * M });
    await s.toman.syncSales();
    expect((await s.figures()).held).toBe(String(14_600_000 - 14_600));
  });

  it("a late link that passes the check takes over the server's record, which does not count twice", async () => {
    const s = setup();
    await s.nameCheck();
    // Room for this hold once, not twice.
    const { code } = await s.ready(100n * M, { ceiling: "20000000" });
    const a = (await s.buy(code, "50000000")).json().purchase;
    s.clock.t += 301;
    expect((await s.get(`/toman/purchases/${a.id}`, cust)).json().state).toBe("expired");
    const h = s.hold({ usdt: "50000000", way: "cash" });
    const { parts: _, ...deal } = s.chain.funded.get(h.tx)![0]!;
    s.chain.floatDeals.push(deal);
    await s.toman.syncSales();
    expect((await s.post(`/toman/purchases/${a.id}/sync`, shop, { txHash: h.tx })).json().purchase).toMatchObject({ state: "held", id: a.id });
    expect((await s.get("/toman/purchases", shop)).json().purchases).toHaveLength(1);
  });

  it("a divided deal books the toman for the part the customer got", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const { id, deal } = await s.held(code, "10000000");
    s.setPart(deal, { state: "closed", paid: false, toPayee: 4_000_000n });
    expect((await s.post(`/toman/purchases/${id}/sync`, cust)).json().purchase.state).toBe("done");
    const e = (await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json().entries;
    expect(e[0]).toMatchObject({ kind: "receive", amount: "1168000" });
  });

  it("evidence is used once across flows, and stays used after the receipts are purged", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const { id, deal } = await s.held(code, "1000000", "transfer");
    expect((await s.post(`/toman/purchases/${id}/paid`, cust, { code: "424242", codeLabel: "کد پیگیری" })).statusCode).toBe(200);
    const { storeReceipt } = await import("../src/toman-sales.js");
    const { loadDataKey: ldk } = await import("../src/toman-crypto.js");
    const k = ldk({ TOMAN_DATA_KEY: "ab".repeat(32) });
    s.setPart(deal, { state: "sent" });
    await s.toman.syncSales();
    expect(storeReceipt(s.db, k, "some-sale", { mime: "image/png", bytes: Buffer.from("x"), code: "424242", codeLabel: "x" }, T).ok).toBe(false);
    s.setPart(deal, { state: "closed", paid: true, toPayee: 1_000_000n });
    await s.post(`/toman/purchases/${id}/received`, shop, { nameMatches: true });
    await s.post(`/toman/purchases/${id}/sync`, shop);
    const { purgePurchaseReceipts } = await import("../src/toman-purchases.js");
    const { loadTomanSettings } = await import("../src/toman-settings.js");
    expect(purgePurchaseReceipts(s.db, loadTomanSettings(s.db), T + 400 * 86_400, 30 * 86_400)).toBe(1);
    const again = await s.held(code, "1000000", "transfer");
    expect((await s.post(`/toman/purchases/${again.id}/paid`, cust, { code: "424242", codeLabel: "کد پیگیری" })).json().code).toBe("evidence-used");
  });

  it("a hawala transfer a ramp order already used cannot settle toman too", async () => {
    const s = setup();
    const { account } = await s.ready();
    await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "29100000", account, method: "transfer", ref: "from-sarraf" }] });
    await s.signAll(shop);
    await s.signAll(sarraf);
    const { consumeOnce, iouSentTxKey } = await import("../src/auth.js");
    const tx = `0x${"f1".repeat(32)}`;
    expect(consumeOnce(s.db, iouSentTxKey(tx), 4_102_444_800, T)).toBe(true);
    s.chain.hawala.set(tx, { from: lo(shop), to: lo(sarraf), amount: 100n * M });
    const q = (await s.post(`/toman/reps/${shop.address}/hawala/quote`, shop, { amount: "29100000" })).json();
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: tx, quote: q.quote })).json().code).toBe("recorded");
    // And the other way: one recorded here is used for the ramp.
    const tx2 = `0x${"f2".repeat(32)}`;
    s.chain.hawala.set(tx2, { from: lo(shop), to: lo(sarraf), amount: 100n * M });
    expect((await s.post(`/toman/reps/${shop.address}/hawala`, shop, { txHash: tx2, quote: q.quote })).statusCode).toBe(201);
    expect(consumeOnce(s.db, iouSentTxKey(tx2), 4_102_444_800, T)).toBe(false);
  });
});

const CODE = { code: "998877665544", codeLabel: "کد پیگیری" };
describe("toman purchases: a number somebody only wrote down never bars the customer's receipt", () => {
  const paid = (s: any, id: string, img = "mine") => s.post(`/toman/purchases/${id}/paid`, cust, { image: png(img), ...CODE });
  it("the representative typed it first: on the same purchase, or as a handover nobody confirmed", async () => {
    const s = setup();
    await s.nameCheck();
    const { code, account } = await s.ready();
    const p = await s.held(code, "5000000", "transfer");
    expect((await s.post(`/toman/purchases/${p.id}/received`, shop, { nameMatches: true, ...CODE })).statusCode).toBe(200);
    expect((await paid(s, p.id)).statusCode).toBe(200);
    // The representative's record stays readable.
    const mine = (await s.get(`/toman/purchases/${p.id}`, shop)).json();
    expect(JSON.stringify(mine)).toContain("998877665544");

    const s2 = setup();
    await s2.nameCheck();
    const r2 = await s2.ready();
    const c = await s2.held(r2.code, "5000000", "cash");
    s2.setPart(c.deal, { state: "closed", paid: true });
    await s2.toman.syncSales();
    const q = await s2.held(r2.code, "5000000", "transfer");
    const h = await s2.post(`/toman/reps/${shop.address}/handovers`, shop, { amount: "1", account: r2.account, method: "card", to: "sarraf", image: png("x"), ...CODE });
    expect(h.statusCode, h.body).toBe(201);
    expect((await paid(s2, q.id)).statusCode).toBe(200);
    expect(account).toBeTruthy();
  });

  it("کارتخوان: one slip, one number, given by both sides; used on chain by the customer", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    await s.acceptPos();
    const p = await s.held(code, "5000000", "pos");
    const r = (await paid(s, p.id)).json();
    s.chain.used.add(r.codeHash);
    s.setPart(p.deal, { state: "sent" });
    await s.toman.syncSales();
    const got = await s.post(`/toman/purchases/${p.id}/received`, shop, { nameMatches: true, ...CODE });
    expect(got.statusCode, got.body).toBe(200);
  });

  it("a purchase never marked paid on chain gives its number back; a confirmed one does not", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    const p = await s.held(code, "5000000", "transfer");
    expect((await paid(s, p.id, "a")).statusCode).toBe(200);
    s.clock.t += 901;
    s.setPart(p.deal, { state: "closed", toPayee: 0n });
    await s.toman.syncSales();
    const q = await s.held(code, "5000000", "transfer");
    expect((await paid(s, q.id, "a")).statusCode).toBe(200);
    expect((await s.post(`/toman/purchases/${q.id}/received`, shop, { nameMatches: true, ...CODE })).statusCode).toBe(200);
    s.setPart(q.deal, { state: "closed", paid: true, toPayee: 5n * M });
    await s.toman.syncSales();
    const z = await s.held(code, "5000000", "transfer");
    expect((await paid(s, z.id, "b")).json().code).toBe("evidence-used");
  });
});

describe("toman purchases: one receipt proves one payment, and helpers bar nobody", () => {
  const R = { image: png("R"), ...CODE };
  const start = async () => {
    const s = setup();
    await s.nameCheck();
    s.home.set(lo(key(7)), lo(sarraf));
    await s.nameCheck(key(7));
    return { s, code: (await s.ready()).code };
  };
  const heldBy = async (s: any, code: string, who: PrivateKeyAccount, way: string, usdt = "5000000") => {
    const b = await s.buy(code, usdt, way, {}, who);
    expect(b.statusCode, b.body).toBe(201);
    const id = b.json().purchase.id as string;
    const h = s.hold((await s.get(`/toman/purchases/${id}`, shop)).json());
    expect((await s.post(`/toman/purchases/${id}/sync`, shop, { txHash: h.tx })).statusCode).toBe(200);
    return { id, deal: h.id as bigint };
  };
  const paid = (s: any, id: string, body: object = R, who = cust) => s.post(`/toman/purchases/${id}/paid`, who, body);

  it("the same customer cannot use it twice: while the first purchase is open, or once it was confirmed", async () => {
    const { s, code } = await start();
    const [a, b] = [await s.held(code, "5000000", "transfer"), await s.held(code, "5000000", "transfer")];
    expect((await paid(s, a.id)).statusCode).toBe(200);
    expect((await paid(s, b.id)).json().code).toBe("evidence-used");
    // Confirmed straight on chain, never marked sent: the escrow did not see the receipt, the server did.
    s.setPart(a.deal, { state: "closed", paid: true, toPayee: 5n * M });
    expect((await paid(s, b.id)).json().code).toBe("evidence-used");
    await s.toman.syncSales();
    expect((await paid(s, b.id)).json().code).toBe("evidence-used");
  });

  it("a hash held aside still counts for the one who used it", async () => {
    const { s, code } = await start();
    const a = await s.held(code, "5000000", "transfer");
    expect((await paid(s, a.id)).statusCode).toBe(200);
    // A helper claims the same slip; the first record steps aside, then its purchase is confirmed.
    const h = await heldBy(s, code, key(7), "transfer");
    expect((await paid(s, h.id, R, key(7))).statusCode).toBe(200);
    s.setPart(a.deal, { state: "closed", paid: true, toPayee: 5n * M });
    await s.toman.syncSales();
    const c = await s.held(code, "5000000", "transfer");
    expect((await paid(s, c.id)).json().code).toBe("evidence-used");
  });

  it("the representative cannot bar it through a helper: sent back, or confirmed on the helper's purchase", async () => {
    for (const how of ["sent-back", "received"]) {
      const { s, code } = await start();
      const p = await s.held(code, "5000000", "transfer");
      const q = await heldBy(s, code, key(7), how === "sent-back" ? "transfer" : "cash", "1000000");
      const r = await s.post(`/toman/purchases/${q.id}/${how}`, shop, how === "sent-back" ? { image: png("zz"), ...CODE } : { nameMatches: true, ...CODE });
      expect(r.statusCode, r.body).toBe(200);
      if (how === "received") {
        s.setPart(q.deal, { state: "closed", paid: true, toPayee: M });
        await s.toman.syncSales();
      }
      expect((await paid(s, p.id, { image: png("mine"), ...CODE })).statusCode).toBe(200);
    }
  });

  it("the customer cannot bar the shop's receipt for a sale with its own purchase", async () => {
    const { s, code } = await start();
    const p = await s.held(code, "1000000", "transfer");
    expect((await paid(s, p.id, CODE)).statusCode).toBe(200);
    const dataKey = loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) });
    const r = { mime: "image/png", bytes: Buffer.from("theirs"), ...CODE };
    expect(storeReceipt(s.db, dataKey, "sale-1", r, s.clock.t).ok).toBe(true);
    // Marked paid on chain: the escrow would refuse the number, so the shop is told at once.
    s.setPart(p.deal, { state: "sent" });
    await s.toman.syncSales();
    expect(storeReceipt(s.db, dataKey, "sale-2", r, s.clock.t).ok).toBe(false);
    expect(storeReceipt(s.db, dataKey, "sale-1", r, s.clock.t).ok).toBe(false);
  });
});

describe("toman purchases: holds seen on chain", () => {
  const deal = (s: any, over: object = {}) => ({ dealId: 77n, owner: lo(sarraf), sarraf: lo(sarraf), customer: lo(cust), trancheId: BigInt(sarraf.address), amount: 5n * M, payBy: s.clock.t + 900, customerPays: true, floatRep: lo(shop), block: 30, blockTime: s.clock.t, ...over });
  it("one a node behind the others did not show at first is still recorded", async () => {
    const s = setup();
    await s.nameCheck();
    await s.ready();
    s.chain.floatDeals.push(deal(s, { dealId: 78n, block: 31 }) as never);
    await s.toman.syncSales();
    s.chain.floatDeals.push(deal(s) as never);
    await s.toman.syncSales();
    expect([s.toman.knownDeal(78n), s.toman.knownDeal(77n)]).toEqual([true, true]);
  });

  it("an unreported hold goes to the one request it fits, also just after it lapsed; else it is recorded with its own way", async () => {
    for (const wait of [0, 301]) {
      const s = setup();
      await s.nameCheck();
      const { code } = await s.ready();
      const id = (await s.buy(code, "5000000", "transfer")).json().purchase.id;
      s.clock.t += wait;
      const h = s.hold({ usdt: "5000000", way: "transfer" });
      const { parts: _, ...d } = s.chain.funded.get(h.tx)![0]!;
      s.chain.floatDeals.push({ ...d, txHash: h.tx } as never);
      await s.toman.syncSales();
      expect((await s.get("/toman/purchases", cust)).json().purchases).toMatchObject([{ id, state: "held", way: "transfer" }]);
    }
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    await s.buy(code, "5000000", "cash");
    const h = s.hold({ usdt: "5000000", way: "transfer" });
    const { parts: _, ...d } = s.chain.funded.get(h.tx)![0]!;
    s.chain.floatDeals.push({ ...d, txHash: h.tx } as never);
    await s.toman.syncSales();
    const held = (await s.get("/toman/purchases", shop)).json().purchases.filter((x: any) => x.state === "held");
    expect(held).toMatchObject([{ way: "transfer", unrequested: true }]);
  });

  it("a hold made before the request existed, or for one cancelled since, is not given to it", async () => {
    const s = setup();
    await s.nameCheck();
    const { code } = await s.ready();
    await s.acceptPos();
    const seen = (h: any, over: object = {}) => {
      const { parts: _, ...d } = s.chain.funded.get(h.tx)![0]!;
      s.chain.floatDeals.push({ ...d, txHash: h.tx, ...over } as never);
    };
    const old = s.hold({ usdt: "5000000", way: "transfer" });
    s.clock.t += 86_400;
    seen(old, { headTime: s.clock.t });
    const id = (await s.buy(code, "5000000", "transfer")).json().purchase.id;
    await s.toman.syncSales();
    expect((await s.get(`/toman/purchases/${id}`, cust)).json().state).toBe("requested");
    const h = s.hold((await s.get(`/toman/purchases/${id}`, shop)).json());
    expect((await s.post(`/toman/purchases/${id}/cancel`, cust)).statusCode).toBe(200);
    s.clock.t += 5;
    seen(h, { headTime: s.clock.t });
    const b = (await s.buy(code, "5000000", "pos")).json().purchase.id;
    await s.toman.syncSales();
    expect((await s.get(`/toman/purchases/${b}`, cust)).json().state).toBe("requested");
  });

  it("a late report does not take a hold over once something was written or booked on it", async () => {
    for (const booked of [false, true]) {
      const s = setup();
      await s.nameCheck();
      const { code } = await s.ready();
      const a = (await s.buy(code, "5000000", "transfer")).json().purchase.id;
      await s.buy(code, "5000000", "transfer");
      const h = s.hold((await s.get(`/toman/purchases/${a}`, shop)).json());
      const { parts: _, ...d } = s.chain.funded.get(h.tx)![0]!;
      s.chain.floatDeals.push({ ...d, txHash: h.tx } as never);
      // Two requests fit it: recorded on its own.
      await s.toman.syncSales();
      const own = `float-${h.id}`;
      if (booked) s.setPart(h.id, { state: "closed", paid: true, toPayee: 5n * M });
      else expect((await s.post(`/toman/purchases/${own}/paid`, cust, { image: png("mine"), ...CODE })).statusCode).toBe(200);
      await s.toman.syncSales();
      expect((await s.post(`/toman/purchases/${a}/sync`, shop, { txHash: h.tx })).statusCode).toBe(409);
      expect((await s.get(`/toman/purchases/${own}`, cust)).json().receipts).toHaveLength(booked ? 0 : 1);
    }
  });
});
