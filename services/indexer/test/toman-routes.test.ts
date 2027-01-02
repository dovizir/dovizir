// Toman through representatives over HTTP: who signs what (EOA and a
// passkey-style smart account through the chain verifier), the data key
// failing closed, the co-signing of ledger entries, the shared card, the
// maintainer's settings, and that members and shops never see an address.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  TOMAN_POS_RISKS_VERSION,
  tomanRepPayload,
  type NameCheckMethod,
} from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { loadDataKey } from "../src/toman-crypto.js";
import { registerTomanRoutes } from "../src/toman-routes.js";
import { canonicalJson, DEFAULT_TOMAN_SETTINGS, toWire } from "../src/toman-settings.js";
import { openDeal, type DealCheckDeps } from "../src/toman-store.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const key = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const sarraf = key(1);
const sarraf2 = key(2);
const shop = key(3);
const cust = key(4);
const stranger = key(5);
const maintainer = key(6);
const passkeyOwner = key(7);
/** A smart-account sarraf (ERC-1271): its signatures are its owner key's, checked by "the chain". */
const SMART = "0x5555555555555555555555555555555555555555";
const lo = (a: PrivateKeyAccount | string) => (typeof a === "string" ? a : a.address).toLowerCase();
const T = 1_800_000_000;
/** An address (not a 32-byte entry hash). */
const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;

function setup(opts: { key?: boolean } = {}) {
  const db = openDb(":memory:");
  const home = new Map<string, string>([
    [lo(shop), lo(sarraf)],
    [lo(cust), lo(sarraf)],
  ]);
  const clock = { t: T };
  const certified = new Set([lo(sarraf), lo(sarraf2), SMART]);
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024 }); // as server.ts
  const dataKey = opts.key === false ? null : loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) });
  registerTomanRoutes(app, {
    db,
    chainId: CHAIN,
    guard: GUARD,
    // The chain client: ECDSA for EOAs, ERC-1271 for the smart account (delegates to its owner key here).
    chain: {
      verifyTypedData: async (x: any) =>
        x.address.toLowerCase() === SMART ? verifyTypedData({ ...x, address: passkeyOwner.address }) : verifyTypedData(x),
    },
    key: dataKey,
    reader: (req) => (typeof req.headers["x-who"] === "string" ? req.headers["x-who"] : null),
    maintainer: async () => maintainer.address,
    homeOf: (x) => home.get(x.toLowerCase()),
    isSarraf: (x) => certified.has(x.toLowerCase()) || [...home.values()].includes(x.toLowerCase()),
    isCertified: (x) => certified.has(x.toLowerCase()),
    sarrafName: (x) => (x === lo(sarraf) ? "Sarafi Ferdowsi" : x === SMART ? "Sarafi Passkey" : null),
    handleOf: (x) => (x === lo(shop) ? "corner-shop" : x === lo(cust) ? "sara" : null),
    now: () => clock.t,
  });
  const as = (who?: PrivateKeyAccount | string) => (who ? { "x-who": lo(who) } : {});
  const get = (url: string, who?: PrivateKeyAccount | string) => app.inject({ method: "GET", url, headers: as(who) });
  const post = (url: string, who: PrivateKeyAccount | string | undefined, payload: object) =>
    app.inject({ method: "POST", url, headers: as(who), payload });

  let n = 0;
  const nameCheck = async (signer: PrivateKeyAccount, claimed: string, member: string, name = "Sara Karimi", method: NameCheckMethod = "in-person") => {
    const check = { sarraf: claimed, member, name, method, issuedAt: clock.t - n++ };
    const signature = await signer.signTypedData(
      buildNameCheckTypedData({ ...check, sarraf: claimed as `0x${string}`, member: member as `0x${string}`, issuedAt: BigInt(check.issuedAt) }, CHAIN, GUARD) as never,
    );
    return post("/toman/names", undefined, { check, signature });
  };
  const terms = { kind: "shop" as "shop" | "branch", ceiling: "500000000", workingAmount: "50000000", pays: ["card", "pol"] as ("card" | "pol")[], receives: ["pos", "cash"] as ("pos" | "cash")[], commissionBps: 10, paused: false };
  const appoint = async (over: Partial<typeof terms> = {}, by = sarraf, rep = lo(shop)) => {
    const t = { ...terms, ...over };
    const issuedAt = clock.t - n++;
    const signature = await by.signTypedData(
      buildTomanActionTypedData({ party: by.address, subject: rep, action: "appoint", payload: tomanRepPayload(t), issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    return post("/toman/reps", by, { appoint: { sarraf: by.address, representative: rep, ...t, issuedAt }, signature });
  };
  const sign = async (who: PrivateKeyAccount, hashes: string[]) => {
    const issuedAt = clock.t - n++;
    const signature = await who.signTypedData(
      buildTomanLedgerSignTypedData({ party: who.address, representative: shop.address, entries: hashes as `0x${string}`[], issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
    );
    return post(`/toman/reps/${shop.address}/ledger/sign`, who, { hashes, issuedAt, signature });
  };
  const dealDeps = (): DealCheckDeps => ({ key: dataKey, settings: DEFAULT_TOMAN_SETTINGS, homeOf: (x) => home.get(x), isCertified: () => true, now: clock.t });
  return { db, app, home, certified, clock, get, post, nameCheck, appoint, sign, dealDeps };
}

describe("checked names", () => {
  it("only the member's own sarraf's signature counts", async () => {
    const s = setup();
    expect((await s.nameCheck(sarraf, lo(sarraf), lo(cust))).statusCode).toBe(201);
    // Wrong signer: someone else signs but claims to be the sarraf.
    expect((await s.nameCheck(stranger, lo(sarraf), lo(cust))).statusCode).toBe(401);
    // A real sarraf, but not this member's.
    expect((await s.nameCheck(sarraf2, lo(sarraf2), lo(cust))).statusCode).toBe(403);
    // A replayed signature.
    const check = { sarraf: lo(sarraf), member: lo(cust), name: "X", method: "in-person", issuedAt: T + 5 };
    const signature = await sarraf.signTypedData(buildNameCheckTypedData({ ...check, sarraf: sarraf.address, member: cust.address, method: "in-person", issuedAt: BigInt(T + 5) }, CHAIN, GUARD) as never);
    expect((await s.post("/toman/names", undefined, { check, signature })).statusCode).toBe(201);
    expect((await s.post("/toman/names", undefined, { check, signature })).statusCode).toBe(409);
    // Stale.
    s.clock.t += 3600;
    expect((await s.post("/toman/names", undefined, { check, signature })).statusCode).toBe(401);
  });

  it("only a certified sarraf checks names; the member is told when its sarraf is not", async () => {
    const s = setup();
    s.certified.delete(lo(sarraf));
    const r = await s.nameCheck(sarraf, lo(sarraf), lo(cust));
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("sarraf-not-certified");
    expect((s.db.prepare("SELECT COUNT(*) AS n FROM toman_names").get() as { n: number }).n).toBe(0);
    expect((await s.get("/toman/names/me", cust)).json()).toMatchObject({ checked: false, sarrafNotCertified: true });
    // The signature was not used up: the same check counts once the sarraf is certified.
    s.certified.add(lo(sarraf));
    expect((await s.nameCheck(sarraf, lo(sarraf), lo(cust))).statusCode).toBe(201);
    expect((await s.get("/toman/names/me", cust)).json()).toMatchObject({ checked: true, sarrafNotCertified: false });
    expect((await s.get(`/toman/names/${cust.address}`, sarraf)).json()).toMatchObject({ checked: true, sarrafNotCertified: false });
  });

  it("works for a passkey smart-account sarraf through the chain (ERC-1271)", async () => {
    const s = setup();
    s.home.set(lo(cust), SMART);
    expect((await s.nameCheck(passkeyOwner, SMART, lo(cust))).statusCode).toBe(201);
    expect((await s.nameCheck(stranger, SMART, lo(cust))).statusCode).toBe(401);
    const me = (await s.get("/toman/names/me", cust)).json();
    expect(me).toMatchObject({ checked: true, by: { name: "Sarafi Passkey" }, name: "Sara Karimi" });
  });

  it("the member sees checked / by whom / when; void after a move to another sarraf", async () => {
    const s = setup();
    expect((await s.get("/toman/names/me")).statusCode).toBe(401);
    expect((await s.get("/toman/names/me", cust)).json()).toMatchObject({ checked: false, void: false, by: null, name: null });
    await s.nameCheck(sarraf, lo(sarraf), lo(cust), "سارا کریمی");
    const me = (await s.get("/toman/names/me", cust)).json();
    expect(me).toMatchObject({ checked: true, void: false, by: { name: "Sarafi Ferdowsi" }, method: "in-person", name: "سارا کریمی" });
    expect(JSON.stringify(me)).not.toMatch(ADDR);
    // The desk reads its own member's check; another sarraf does not.
    expect((await s.get(`/toman/names/${cust.address}`, sarraf)).json()).toMatchObject({ checked: true, name: "سارا کریمی" });
    expect((await s.get(`/toman/names/${cust.address}`, sarraf2)).statusCode).toBe(403);
    // Moved: the old check is void, and the old sarraf can no longer read it.
    s.home.set(lo(cust), lo(sarraf2));
    expect((await s.get("/toman/names/me", cust)).json()).toMatchObject({ checked: false, void: true, name: null });
    expect((await s.get(`/toman/names/${cust.address}`, sarraf)).statusCode).toBe(403);
    expect(openDeal(s.db, s.dealDeps(), { customer: lo(cust), sarraf: lo(sarraf2), usdt: 1_000_000n, direction: "customer-sells" })).toMatchObject({
      ok: false,
      code: "name-void",
    });
    // The old sarraf's signature cannot revive it.
    expect((await s.nameCheck(sarraf, lo(sarraf), lo(cust))).statusCode).toBe(403);
    expect((await s.nameCheck(sarraf2, lo(sarraf2), lo(cust))).statusCode).toBe(201);
    expect((await s.get("/toman/names/me", cust)).json()).toMatchObject({ checked: true, void: false });
  });

  it("fail closed without the data key", async () => {
    const s = setup({ key: false });
    expect((await s.nameCheck(sarraf, lo(sarraf), lo(cust))).statusCode).toBe(503);
    expect((await s.get("/toman/names/me", cust)).statusCode).toBe(503);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM toman_names").get()).toEqual({ n: 0 });
  });
});

describe("representatives", () => {
  it("need a ceiling, a sponsored shop, and the sarraf's signature", async () => {
    const s = setup();
    const noCeiling = await s.post("/toman/reps", sarraf, { appoint: { sarraf: sarraf.address, representative: shop.address, kind: "shop", workingAmount: "0", pays: [], receives: [], paused: false, issuedAt: T }, signature: `0x${"11".repeat(65)}` });
    expect(noCeiling.statusCode).toBe(400);
    expect((await s.appoint({ ceiling: "0" })).statusCode).toBe(400);
    expect((await s.appoint({}, sarraf2)).statusCode).toBe(403); // not sarraf2's member
    expect((await s.appoint({}, sarraf, lo(stranger))).statusCode).toBe(403); // not a member at all
    expect((await s.appoint()).statusCode).toBe(201);
    expect((await s.appoint({ kind: "branch" }, sarraf2, lo(shop))).statusCode).toBe(403); // another sarraf's member
  });

  it("a sarraf cannot take another sarraf as its branch (which would lock that sarraf out of its own)", async () => {
    const s = setup();
    expect((await s.appoint({ kind: "branch" }, sarraf, lo(sarraf2))).statusCode).toBe(403);
    expect((await s.appoint({ kind: "branch" }, sarraf2, lo(sarraf2))).statusCode).toBe(201); // its own account is fine
    expect((await s.appoint({ kind: "branch" }, sarraf, lo(stranger))).statusCode).toBe(201); // nobody's member: fine
  });

  it("the shop sees itself without addresses; the sarraf's map has them", async () => {
    const s = setup();
    await s.appoint();
    expect((await s.post("/toman/rep/self", shop, { open: true, ownOffer: "5000000" })).statusCode).toBe(200);
    const acc = await s.post("/toman/rep/accounts", shop, { bank: "melli", kind: "business", receives: true, pays: true });
    expect(acc.statusCode).toBe(201);
    const mine = (await s.get("/toman/rep", shop)).json();
    expect(mine.representative).toMatchObject({ kind: "shop", open: true, ownOffer: "5000000", ceiling: "500000000", sarraf: { name: "Sarafi Ferdowsi" }, posUsable: false });
    expect(JSON.stringify(mine)).not.toMatch(ADDR);
    const map = (await s.get("/toman/reps", sarraf)).json();
    expect(map.representatives[0]).toMatchObject({ representative: lo(shop), handle: "corner-shop", figures: { held: "0", readyToPay: "0" } });
    expect((await s.get("/toman/reps", shop)).statusCode).toBe(403);
    expect((await s.get("/toman/rep", stranger)).statusCode).toBe(404);
  });

  it("کارتخوان needs the sarraf's choice and the representative's signed acceptance of both risks", async () => {
    const s = setup();
    await s.appoint({ receives: ["cash"] });
    const accept = async (who: PrivateKeyAccount, signer = who) => {
      const issuedAt = s.clock.t;
      const signature = await signer.signTypedData(
        buildTomanActionTypedData({ party: who.address, subject: lo(who), action: "accept-pos", payload: TOMAN_POS_RISKS_VERSION, issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
      );
      return s.post("/toman/rep/accept-pos", who, { issuedAt, signature });
    };
    expect((await accept(shop)).statusCode).toBe(409);
    s.clock.t += 10;
    expect((await s.appoint({ receives: ["pos", "cash"] })).statusCode).toBe(201);
    expect((await accept(shop, stranger)).statusCode).toBe(401);
    s.clock.t += 1;
    expect((await accept(shop)).statusCode).toBe(200);
    expect((await s.get("/toman/rep", shop)).json().representative).toMatchObject({ posAccepted: true, posUsable: true });
  });
});

describe("the ledger over HTTP", () => {
  it("is co-signed by both sides; tampering stops it", async () => {
    const s = setup();
    await s.appoint();
    const { account } = (await s.post("/toman/rep/accounts", shop, { bank: "melli", kind: "business", receives: true, pays: true })).json();
    // Settling has its own routes now (a handover carries its receipt; buying with hawala is read on chain).
    expect((await s.post(`/toman/reps/${shop.address}/ledger`, sarraf, { entries: [{ kind: "handover-confirmed", amount: "1000", ref: "h" }] })).statusCode).toBe(400);
    expect((await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "handover-sent", amount: "1000", account: account.id, method: "pol", ref: "h" }] })).statusCode).toBe(400);
    expect((await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "buy-with-hawala", amount: "1000", ref: "h" }] })).statusCode).toBe(400);
    expect((await s.post(`/toman/reps/${shop.address}/ledger`, stranger, { entries: [{ kind: "receive", amount: "1000", account: account.id, method: "transfer", ref: "h" }] })).statusCode).toBe(403);
    expect((await s.post(`/toman/reps/${shop.address}/ledger`, sarraf, { entries: [{ kind: "receive", amount: "1000", account: account.id, method: "transfer", ref: "h" }] })).statusCode).toBe(403);
    const sent = await s.post(`/toman/reps/${shop.address}/ledger`, shop, { entries: [{ kind: "receive", amount: "1000000", account: account.id, method: "transfer", ref: "h1" }] });
    expect(sent.statusCode).toBe(201);
    const [entry] = sent.json().entries;
    expect(entry).toMatchObject({ kind: "receive", proposedBy: "representative", signedBy: { representative: false, sarraf: false } });
    expect(JSON.stringify(sent.json())).not.toMatch(ADDR);

    expect((await s.sign(stranger, [entry.hash])).statusCode).toBe(403);
    let r = await s.sign(shop, [entry.hash]);
    expect(r.json()).toMatchObject({ ok: true, counted: [] }); // one side only
    r = await s.sign(sarraf, [entry.hash]);
    expect(r.json().counted).toEqual([entry.hash]);
    expect(r.json().figures.held).toBe("1000000");
    const ledger = (await s.get(`/toman/reps/${shop.address}/ledger`, shop)).json();
    expect(ledger.verified).toBe(true);
    expect(ledger.entries[0].signedBy).toEqual({ representative: true, sarraf: true });
    expect(JSON.stringify(ledger)).not.toMatch(ADDR);
    expect((await s.get(`/toman/reps/${shop.address}/audit`, sarraf)).json()).toMatchObject({ ok: true, signatures: 2, badSignatures: 0 });
    expect((await s.get(`/toman/reps/${shop.address}/audit`, shop)).statusCode).toBe(403);

    // A forged signature record is caught by the audit.
    s.db.prepare("UPDATE toman_ledger_sigs SET signature = ? WHERE signer = ?").run(`0x${"11".repeat(65)}`, lo(sarraf));
    expect((await s.get(`/toman/reps/${shop.address}/audit`, maintainer)).json()).toMatchObject({ ok: false, badSignatures: 1 });
    // An edited entry: the ledger no longer verifies and nothing more can be signed.
    s.db.prepare("UPDATE toman_ledger SET amount = '1'").run();
    expect((await s.get(`/toman/reps/${shop.address}/ledger`, sarraf)).json()).toMatchObject({ verified: false, figures: { tampered: true } });
    expect((await s.sign(shop, [entry.hash])).statusCode).toBe(409);
  });
});

describe("deals: names and the one card", () => {
  it("the other side sees the checked name; only the sarraf and the paying representative get the card", async () => {
    const s = setup();
    await s.appoint();
    await s.nameCheck(sarraf, lo(sarraf), lo(cust), "Sara Karimi");
    const r = openDeal(s.db, s.dealDeps(), {
      customer: lo(cust),
      sarraf: lo(sarraf),
      rep: lo(shop),
      usdt: 50_000_000n,
      direction: "customer-sells",
      card: { card: "6037991234567893", holder: "Sara Karimi" },
    });
    if (!r.ok) throw new Error(r.code);
    const id = r.deal.id;
    const atShop = (await s.get(`/toman/deals/${id}`, shop)).json();
    expect(atShop.customer).toMatchObject({ handle: "sara", checkedName: { name: "Sara Karimi", by: { name: "Sarafi Ferdowsi" }, method: "in-person" } });
    expect(JSON.stringify(atShop)).not.toMatch(ADDR);
    const mine = (await s.get(`/toman/deals/${id}`, cust)).json();
    expect(mine).toMatchObject({ role: "customer", representative: { handle: "corner-shop" }, sarraf: { name: "Sarafi Ferdowsi" } });
    expect(JSON.stringify(mine)).not.toMatch(ADDR);
    expect((await s.get(`/toman/deals/${id}`, sarraf)).json().customer.address).toBe(lo(cust)); // sarrafs may see more
    expect((await s.get(`/toman/deals/${id}`, stranger)).statusCode).toBe(404);

    expect((await s.get(`/toman/deals/${id}/card`, shop)).json().card).toEqual({ card: "6037991234567893", holder: "Sara Karimi" });
    expect((await s.get(`/toman/deals/${id}/card`, sarraf)).statusCode).toBe(200);
    expect((await s.get(`/toman/deals/${id}/card`, cust)).statusCode).toBe(404);
    expect((await s.get(`/toman/deals/${id}/card`, stranger)).statusCode).toBe(404);
    expect((await s.get(`/toman/deals/${id}/card`)).statusCode).toBe(401);
    expect(JSON.stringify(s.db.prepare("SELECT * FROM toman_deals").all())).not.toContain("6037991234567893");
  });
});

describe("review fixes over HTTP", () => {
  it("the maintainer settings route is rate limited per IP before any signature check", async () => {
    const s = setup();
    const bad = { settings: toWire(DEFAULT_TOMAN_SETTINGS), issuedAt: T, signature: `0x${"11".repeat(65)}` };
    const codes: number[] = [];
    for (let i = 0; i < 62; i++) codes.push((await s.post("/admin/toman-settings", undefined, bad)).statusCode);
    expect(codes.slice(0, 60).every((c) => c === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("the appointment route is rate limited per IP before the body is checked", async () => {
    const s = setup();
    const codes: number[] = [];
    for (let i = 0; i < 62; i++) codes.push((await s.post("/toman/reps", undefined, {})).statusCode);
    expect(codes.slice(0, 60).every((c) => c === 400)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("a long array is refused by its size, before its elements are checked", async () => {
    const s = setup();
    await s.appoint();
    const long = Array(20_000).fill(0);
    const ledger = `/toman/reps/${shop.address}/ledger`;
    expect((await s.post("/toman/reps", undefined, { appoint: { pays: long } })).statusCode).toBe(413);
    expect((await s.post("/admin/toman-settings", undefined, { settings: { bankLimits: { arrival: { holidays: long } } }, issuedAt: T, signature: `0x${"11".repeat(65)}` })).statusCode).toBe(413);
    expect((await s.post("/toman/rep/self", shop, { limits: { methods: { ...long } } })).statusCode).toBe(413);
    expect((await s.post(ledger, shop, { entries: long })).statusCode).toBe(413);
    expect((await s.post(`${ledger}/sign`, shop, { hashes: long })).statusCode).toBe(413);
  });

  it("the longest bodies the schemas allow still fit", async () => {
    const s = setup();
    await s.appoint();
    const signature = `0x${"11".repeat(4096)}`;
    const appoint = { sarraf: sarraf.address, representative: shop.address, kind: "branch", ceiling: "9".repeat(16), workingAmount: "9".repeat(16), pays: ["card", "pol", "paya", "satna"], receives: ["pos", "transfer", "cash"], commissionBps: 100, paused: false, issuedAt: T };
    expect((await s.post("/toman/reps", undefined, { appoint, signature })).statusCode).toBe(401);
    const w = toWire(DEFAULT_TOMAN_SETTINGS);
    const settings = { ...w, bankLimits: { ...w.bankLimits, arrival: { ...w.bankLimits.arrival, holidays: Array(400).fill("2027-01-01") } } };
    expect((await s.post("/admin/toman-settings", undefined, { settings, issuedAt: T, signature })).statusCode).toBe(401);
    expect((await s.post(`/toman/reps/${shop.address}/ledger/sign`, shop, { hashes: Array(50).fill(`0x${"ab".repeat(32)}`), issuedAt: T, signature })).statusCode).toBe(401);
  });

  it("the ledger refuses a flood of proposals the other side has not signed", async () => {
    const s = setup();
    await s.appoint();
    const { account } = (await s.post("/toman/rep/accounts", shop, { bank: "melli", kind: "business", receives: true, pays: true })).json();
    const ten = { entries: Array(10).fill({ kind: "receive", amount: "1", account: account.id, method: "transfer", ref: "x" }) };
    for (let i = 0; i < 10; i++) {
      s.clock.t += 30; // stay inside the write rate limit
      expect((await s.post(`/toman/reps/${shop.address}/ledger`, shop, ten)).statusCode).toBe(201);
    }
    s.clock.t += 30;
    const r = await s.post(`/toman/reps/${shop.address}/ledger`, shop, ten);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/wait for a signature/);
  });
});

describe("maintainer settings", () => {
  it("are signed by the maintainer, newer each time, and change the deal limits", async () => {
    const s = setup();
    const w = toWire(DEFAULT_TOMAN_SETTINGS);
    expect((await s.get("/toman/settings")).json()).toEqual(w);
    const settings = { ...w, deal: { perDealUsdt: "5000", perCustomer7dUsdt: "15000" } };
    const send = async (signer: PrivateKeyAccount, issuedAt: number, body = settings) => {
      const signature = await signer.signTypedData(
        buildTomanActionTypedData({ party: maintainer.address, subject: "toman", action: "settings", payload: canonicalJson(body), issuedAt: BigInt(issuedAt) }, CHAIN, GUARD) as never,
      );
      return s.post("/admin/toman-settings", undefined, { settings: body, issuedAt, signature });
    };
    expect((await send(stranger, T)).statusCode).toBe(401);
    expect((await send(maintainer, T)).statusCode).toBe(201);
    expect((await s.get("/toman/settings")).json().deal).toEqual({ perDealUsdt: "5000", perCustomer7dUsdt: "15000" });
    expect((await send(maintainer, T - 1, w)).statusCode).toBe(409); // an older signature cannot roll it back
    expect((await s.post("/admin/toman-settings", undefined, { settings: { ...w, deal: { perDealUsdt: "x" } }, issuedAt: T, signature: `0x${"11".repeat(65)}` })).statusCode).toBe(400);
  });
});
