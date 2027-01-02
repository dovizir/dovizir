// Toman through representatives, stage 2: the rules without HTTP. Encryption,
// the co-signed ledger, the three figures, the stop-receiving rule, settling,
// commission / bank fees / mid rate from the design's examples, and the one
// deal check.
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { loadDataKey, NoDataKey, open, seal } from "../src/toman-crypto.js";
import {
  addWorkingDays,
  bankFeeOf,
  bankMonthOf,
  commissionOf,
  DEFAULT_TOMAN_SETTINGS as S,
  fromWire,
  midRate,
  nextWorkingDayStart,
  settingsWire,
  toWire,
  USDT,
  usdtForTomanAtMid,
} from "../src/toman-settings.js";
import {
  addAccount,
  appendEntries,
  appendPayment,
  autoAcceptLeft,
  checkTomanDeal,
  dealCard,
  EntryRefused,
  entriesOf,
  figuresOf,
  getRep,
  initTomanSchema,
  LedgerTampered,
  luhnOk,
  MAX_PENDING_PROPOSALS,
  nameStatus,
  openDeal,
  patchRepSelf,
  purgeEnded,
  recordLedgerSignature,
  requestSettle,
  reserve,
  saleDecision,
  setDealStatus,
  shebaOk,
  storeNameCheck,
  upsertRep,
  verifyChain,
  type DealCheckDeps,
  type Entry,
} from "../src/toman-store.js";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const SARRAF = a(1), SARRAF2 = a(2), REP = a(3), CUST = a(4), CUST2 = a(5);
const D = { chainId: 31337, guard: "0x3333333333333333333333333333333333333333" };
const KEY = loadDataKey({ TOMAN_DATA_KEY: "11".repeat(32) })!;
const M = 1_000_000n;
/** Wednesday 23 December 2026 (2 Dey 1405), 10:00 in Tehran. */
const T0 = Date.UTC(2026, 11, 23, 6, 30) / 1000;
const DAY = 86_400;

function setup() {
  const db = openDb(":memory:");
  initTomanSchema(db);
  const home = new Map<string, string>([
    [REP, SARRAF],
    [CUST, SARRAF],
    [CUST2, SARRAF2],
  ]);
  return { db, home };
}

function appoint(db: ReturnType<typeof openDb>, over: Partial<Parameters<typeof upsertRep>[3]> = {}, t = T0) {
  expect(
    upsertRep(db, SARRAF, REP, { kind: "shop", ceiling: 2_000n * M, workingAmount: 0n, pays: ["card", "pol", "paya"], receives: ["pos", "transfer", "cash"], commissionBps: 10, paused: false, ...over }, t, t),
  ).toBe("ok");
}

/** Both sides co-sign (the routes verify the signatures; here they are trusted). */
function cosign(db: ReturnType<typeof openDb>, entries: Entry[], t = T0) {
  const hashes = entries.map((e) => e.hash);
  recordLedgerSignature(db, REP, REP, hashes, t, "0xrep", t);
  recordLedgerSignature(db, REP, SARRAF, hashes, t, "0xsarraf", t);
}

describe("encryption at rest", () => {
  it("round-trips, binds the row, and fails closed without a key", () => {
    const blob = seal(KEY, "مریم احمدی", "name|0xabc");
    expect(blob).not.toContain("مریم");
    expect(open(KEY, blob, "name|0xabc")).toBe("مریم احمدی");
    expect(open(KEY, blob, "name|0xdef")).toBeNull(); // copied to another row
    expect(open(loadDataKey({ TOMAN_DATA_KEY: "22".repeat(32) }), blob, "name|0xabc")).toBeNull();
    const flipped = blob.slice(0, -4) + (blob.at(-4) === "A" ? "B" : "A") + blob.slice(-3);
    expect(open(KEY, flipped, "name|0xabc")).toBeNull();
    // No key, a short key, or a malformed one: no key at all.
    expect(loadDataKey({})).toBeNull();
    expect(loadDataKey({ TOMAN_DATA_KEY: "11".repeat(31) })).toBeNull();
    expect(loadDataKey({ TOMAN_DATA_KEY: "not a key" })).toBeNull();
    expect(loadDataKey({ TOMAN_DATA_KEY: Buffer.alloc(32, 7).toString("base64") })).not.toBeNull();
    expect(() => seal(null, "x", "y")).toThrow(NoDataKey);
    expect(() => open(null, blob, "y")).toThrow(NoDataKey);
    // The key never prints.
    expect(JSON.stringify(KEY)).toBe('"<toman data key>"');
  });

  it("stores no name without a key, and never the name in plain text", () => {
    const { db } = setup();
    expect(() =>
      storeNameCheck(db, null, { member: CUST, sarraf: SARRAF, name: "Maryam Ahmadi", method: "in-person", issuedAt: T0, signature: "0x12" }, T0),
    ).toThrow(NoDataKey);
    expect(db.prepare("SELECT COUNT(*) AS n FROM toman_names").get()).toEqual({ n: 0 });
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Maryam Ahmadi", method: "in-person", issuedAt: T0, signature: "0x1234abcd" }, T0);
    const raw = JSON.stringify(db.prepare("SELECT * FROM toman_names").all());
    expect(raw).not.toContain("Maryam");
    expect(raw).not.toContain("1234abcd"); // the signature would let a database reader test name guesses
  });
});

describe("money rules from the design's tables", () => {
  it("commission and bank fees", () => {
    expect(commissionOf(9_000_000n)).toBe(9_000n);
    const rows: Array<[bigint, "card" | "pol", bigint, bigint, bigint]> = [
      [1n * M, "card", 1_000n, 1_100n, -100n],
      [10n * M, "card", 10_000n, 4_250n, 5_750n],
      [100n * M, "pol", 100_000n, 20_000n, 80_000n],
    ];
    for (const [amount, method, commission, fee, left] of rows) {
      expect(commissionOf(amount)).toBe(commission);
      expect(bankFeeOf(amount, method, S)).toBe(fee);
      expect(commissionOf(amount) - bankFeeOf(amount, method, S)).toBe(left);
    }
    expect(bankFeeOf(1_000n, "pol", S)).toBe(800n); // at least 800
    expect(bankFeeOf(1_000_000_000n, "satna", S)).toBe(50_000n); // at most 50,000
    expect(bankFeeOf(1_000n, "pos", S)).toBe(240n);
  });

  it("buying toman with hawala at the mid rate", () => {
    expect(midRate(290_000n, 292_000n).rate).toBe(291_000n);
    expect(usdtForTomanAtMid(29_100_000n, 290_000n, 292_000n)).toBe(100n * USDT);
    // Rounded up: the debt is cleared in full.
    expect(usdtForTomanAtMid(1n, 290_000n, 292_000n)).toBe(4n);
  });

  it("working days skip Friday; کارتخوان arrives the next working day", () => {
    const thu = T0 + DAY; // Thursday 24 Dec
    expect(new Date(addWorkingDays(thu, 1, S) * 1000).toISOString()).toBe("2026-12-26T06:30:00.000Z"); // Saturday
    expect(nextWorkingDayStart(thu, S)).toBe(Date.UTC(2026, 11, 25, 20, 30) / 1000); // Saturday 00:00 Tehran
    expect(bankMonthOf(T0, S)).toBe("1405-10");
  });

  it("settings survive the wire form, and the per-deal limit stays within the 7-day one", () => {
    expect(fromWire(settingsWire.parse(toWire(S)))).toEqual(S);
    const w = toWire(S);
    expect(settingsWire.safeParse({ ...w, deal: { perDealUsdt: "30000", perCustomer7dUsdt: "20000" } }).success).toBe(false);
  });
});

describe("the co-signed ledger", () => {
  it("an entry counts only once both sides signed it", () => {
    const { db } = setup();
    appoint(db);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    const batch = appendPayment(db, D, S, REP, REP, { kind: "receive", amount: 10n * M, account: acc.id, method: "transfer", ref: "deal-1" }, T0);
    expect(batch.map((e) => e.kind)).toEqual(["receive", "commission"]);
    expect(figuresOf(db, REP, S, D, T0)!.held).toBe(0n);
    expect(figuresOf(db, REP, S, D, T0)!.unsigned).toBe(2);
    recordLedgerSignature(db, REP, REP, batch.map((e) => e.hash), T0, "0xrep", T0);
    expect(figuresOf(db, REP, S, D, T0)!.held).toBe(0n); // one side is not enough
    recordLedgerSignature(db, REP, SARRAF, batch.map((e) => e.hash), T0, "0xsarraf", T0);
    const f = figuresOf(db, REP, S, D, T0)!;
    expect(f.held).toBe(10n * M - 10_000n);
    expect(f.commissionEarned).toBe(10_000n);
    expect(f.unsigned).toBe(0);
    // Nobody else signs.
    expect(() => recordLedgerSignature(db, REP, a(9), [batch[0].hash], T0, "0x", T0)).toThrow(/only the representative and the sarraf/);
  });

  it("a payment out carries its commission and the bank fee the sarraf repays", () => {
    const { db } = setup();
    appoint(db);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, SARRAF, [{ kind: "receive", amount: 20n * M, account: acc.id, method: "transfer" }], T0));
    const pay = appendPayment(db, D, S, REP, REP, { kind: "pay", amount: 10n * M, account: acc.id, method: "card", ref: "deal-2" }, T0);
    expect(pay.map((e) => [e.kind, e.amount])).toEqual([["pay", 10n * M], ["commission", 10_000n], ["bank-fee", 4_250n]]);
    cosign(db, pay);
    expect(figuresOf(db, REP, S, D, T0)!.held).toBe(20n * M - 10n * M - 10_000n - 4_250n);
  });

  it("any edit to a stored entry is detected", () => {
    const { db } = setup();
    appoint(db);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, REP, [
      { kind: "receive", amount: 5n * M, account: acc.id, method: "cash" },
      { kind: "receive", amount: 7n * M, account: acc.id, method: "cash" },
    ], T0));
    expect(() => verifyChain(entriesOf(db, REP), D)).not.toThrow();
    db.prepare("UPDATE toman_ledger SET amount = '1' WHERE seq = 2").run();
    expect(() => figuresOf(db, REP, S, D, T0)).toThrow(LedgerTampered);
    db.prepare("UPDATE toman_ledger SET amount = ? WHERE seq = 2").run(String(7n * M));
    expect(() => figuresOf(db, REP, S, D, T0)).not.toThrow();
    db.prepare("DELETE FROM toman_ledger WHERE seq = 1").run(); // a dropped entry breaks the chain
    expect(() => verifyChain(entriesOf(db, REP), D)).toThrow(LedgerTampered);
  });
});

describe("the three figures", () => {
  it("held, on its way (کارتخوان until the next working day), ready to pay", () => {
    const { db } = setup();
    appoint(db);
    const both = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    const inOnly = addAccount(db, REP, { bank: "mellat", kind: "business", receives: true, pays: false, hasCard: true, nickname: "" }, T0);
    const thu = T0 + DAY;
    cosign(db, appendEntries(db, D, REP, REP, [
      { kind: "receive", amount: 50n * M, account: both.id, method: "pos" },
      { kind: "receive", amount: 30n * M, account: both.id, method: "transfer" },
      { kind: "receive", amount: 20n * M, account: inOnly.id, method: "transfer" },
    ], thu), thu);
    let f = figuresOf(db, REP, S, D, thu)!;
    expect(f.held).toBe(100n * M);
    expect(f.onItsWay).toBe(50n * M);
    expect(f.notInPayingAccounts).toBe(20n * M); // only receives: not ready until moved
    expect(f.readyToPay).toBe(30n * M);
    // Friday is not a working day: still on its way.
    expect(figuresOf(db, REP, S, D, thu + DAY)!.onItsWay).toBe(50n * M);
    // Saturday it has arrived; moving the receive-only toman makes it ready too.
    const sat = T0 + 3 * DAY;
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "move", amount: 20n * M, account: inOnly.id, toAccount: both.id, method: "pol" }], sat), sat);
    f = figuresOf(db, REP, S, D, sat)!;
    expect([f.onItsWay, f.notInPayingAccounts, f.readyToPay]).toEqual([0n, 0n, 100n * M]);
    // Reserved for an accepted payment.
    reserve(db, REP, { amount: 15n * M, account: both.id, method: "card", auto: true, ttl: 900 }, sat);
    expect(figuresOf(db, REP, S, D, sat)!.readyToPay).toBe(85n * M);
    // Never more than the accounts can still send today.
    patchRepSelf(db, REP, { limits: { person: { business: { daily: 40n * M } } } }, S, sat);
    f = figuresOf(db, REP, S, D, sat)!;
    // 40M a day at melli. The move used mellat's limit (it left from there), not melli's.
    expect(f.sendableToday).toBe(40n * M);
    expect(f.readyToPay).toBe(40n * M);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "pay", amount: 25n * M, account: both.id, method: "pol" }], sat), sat);
    f = figuresOf(db, REP, S, D, sat)!;
    expect([f.held, f.sendableToday, f.readyToPay]).toEqual([75n * M, 15n * M, 15n * M]);
  });

  it("stops receiving: a personal account sending 300 million a day reaches its 1.5 billion month in five days", () => {
    const { db } = setup();
    appoint(db, { ceiling: 10_000n * M });
    const acc = addAccount(db, REP, { bank: "melli", kind: "personal", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    const day = (k: number) => T0 + k * DAY;
    // Before anything: one day's sending (300M) is the room.
    let f = figuresOf(db, REP, S, D, day(0))!;
    expect([f.sendableToday, f.receiveRoom, f.stopReceiving]).toEqual([300n * M, 300n * M, null]);
    for (let k = 0; k < 5; k++) {
      cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 300n * M, account: acc.id, method: "transfer" }], day(k)), day(k));
      f = figuresOf(db, REP, S, D, day(k))!;
      expect(f.stopReceiving).toBe("holding-a-days-sending"); // holds one day's sending
      cosign(db, appendEntries(db, D, REP, REP, [{ kind: "pay", amount: 300n * M, account: acc.id, method: "paya" }], day(k) + 60), day(k) + 60);
      f = figuresOf(db, REP, S, D, day(k) + 60)!;
      expect([f.sendableToday, f.stopReceiving]).toEqual([0n, "sent-limit-reached"]); // today's limit reached
      expect(f.accounts[0].sentThisMonth).toBe(BigInt(k + 1) * 300n * M);
    }
    // Day six: the month is used up, so nothing can be sent and nothing more is received.
    f = figuresOf(db, REP, S, D, day(5))!;
    expect([f.sendableToday, f.receiveRoom, f.stopReceiving]).toEqual([0n, 0n, "sent-limit-reached"]);
  });

  it("a month remainder smaller than a day's limit is the day's limit", () => {
    const { db } = setup();
    appoint(db, { ceiling: 10_000n * M });
    const acc = addAccount(db, REP, { bank: "melli", kind: "personal", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    for (let k = 0; k < 5; k++) {
      const t = T0 + k * DAY;
      const amount = k < 4 ? 300n * M : 150n * M; // 1.35 billion sent this month
      cosign(db, appendEntries(db, D, REP, REP, [
        { kind: "receive", amount, account: acc.id, method: "transfer" },
        { kind: "pay", amount, account: acc.id, method: "paya" },
      ], t), t);
    }
    const t = T0 + 5 * DAY;
    let f = figuresOf(db, REP, S, D, t)!;
    expect([f.sendableToday, f.receiveRoom]).toEqual([150n * M, 150n * M]);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 150n * M, account: acc.id, method: "transfer" }], t), t);
    f = figuresOf(db, REP, S, D, t)!;
    expect([f.held, f.receiveRoom, f.stopReceiving]).toEqual([150n * M, 0n, "holding-a-days-sending"]);
  });

  it("accounts at one bank share a person's limit; different banks add up", () => {
    const { db } = setup();
    appoint(db);
    addAccount(db, REP, { bank: "melli", kind: "personal", receives: false, pays: true, hasCard: true, nickname: "a" }, T0);
    addAccount(db, REP, { bank: "melli", kind: "personal", receives: false, pays: true, hasCard: true, nickname: "b" }, T0);
    addAccount(db, REP, { bank: "saman", kind: "personal", receives: false, pays: true, hasCard: true, nickname: "c" }, T0);
    expect(figuresOf(db, REP, S, D, T0)!.sendableToday).toBe(600n * M);
  });

  it("paused, the ceiling, and 'my limit is used up today'", () => {
    const { db } = setup();
    appoint(db, { ceiling: 100n * M });
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 100n * M, account: acc.id, method: "cash" }], T0));
    expect(figuresOf(db, REP, S, D, T0)!.stopReceiving).toBe("ceiling");
    patchRepSelf(db, REP, { usedUpToday: true }, S, T0);
    let f = figuresOf(db, REP, S, D, T0)!;
    expect([f.stopReceiving, f.sendableToday, f.readyToPay]).toEqual(["limit-used-up", 0n, 0n]);
    expect(figuresOf(db, REP, S, D, T0 + DAY)!.stopReceiving).toBe("ceiling"); // a new day
    appoint(db, { ceiling: 100n * M, paused: true }, T0 + 1);
    f = figuresOf(db, REP, S, D, T0 + DAY)!;
    expect([f.stopReceiving, f.receiveRoom]).toEqual(["paused", 0n]);
  });
});

describe("flow 1: what happens to a sale at a representative", () => {
  it("follows the design's table, with the 50 USDT example", () => {
    const { db } = setup();
    appoint(db, { ceiling: 100n * M });
    patchRepSelf(db, REP, { open: true, ownOffer: 6n * M }, S, T0);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 8_700_000n, account: acc.id, method: "cash" }], T0));
    const r = getRep(db, REP)!;
    const f = figuresOf(db, REP, S, D, T0)!;
    expect(f.readyToPay).toBe(8_700_000n);
    expect(saleDecision(r, f, 5n * M, 1, 15n * M)).toEqual({ decision: "accept" });
    expect(saleDecision(r, f, 5n * M, 0, 15n * M)).toEqual({ decision: "ask-representative", fromOwn: 0n });
    // 50 USDT at 290,000 = 14,500,000: 8,700,000 of the sarraf's toman and 5,800,000 of the shop's.
    expect(saleDecision(r, f, 14_500_000n, 1, 15n * M)).toEqual({ decision: "ask-representative", fromOwn: 5_800_000n });
    expect(saleDecision({ ...r, ownOffer: 0n }, f, 14_500_000n, 1, 15n * M)).toEqual({ decision: "refuse", most: 8_700_000n });
    expect(saleDecision({ ...r, open: false }, f, 1n * M, 1, 15n * M)).toEqual({ decision: "refuse", most: 0n });
  });
});

describe("automatic acceptances", () => {
  it("one کارت به کارت and one پل per paying account per day", () => {
    const { db } = setup();
    appoint(db);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    expect([autoAcceptLeft(db, REP, acc.id, "card", S, T0), autoAcceptLeft(db, REP, acc.id, "pol", S, T0)]).toEqual([1, 1]);
    reserve(db, REP, { amount: 1n * M, account: acc.id, method: "card", auto: true, ttl: 900 }, T0);
    reserve(db, REP, { amount: 1n * M, account: acc.id, method: "pol", auto: false, ttl: 900 }, T0); // the representative accepted this one
    expect([autoAcceptLeft(db, REP, acc.id, "card", S, T0), autoAcceptLeft(db, REP, acc.id, "pol", S, T0)]).toEqual([0, 1]);
    expect(autoAcceptLeft(db, REP, acc.id, "card", S, T0 + DAY)).toBe(1); // a new local day
    expect(autoAcceptLeft(db, REP, acc.id, "paya", S, T0)).toBe(0); // only card and پل are automatic
  });
});

describe("settling with the sarraf", () => {
  it("one working day, then no new deals that bring toman in", () => {
    const { db, home } = setup();
    appoint(db, { workingAmount: 10n * M });
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 50n * M, account: acc.id, method: "cash" }], T0));
    const f = figuresOf(db, REP, S, D, T0)!;
    expect(() => requestSettle(db, REP, f, 41n * M, S, T0)).toThrow(/at most 40000000/);
    const asked = requestSettle(db, REP, f, undefined, S, T0);
    expect(asked.amount).toBe(40n * M); // everything ready above the working amount
    expect(asked.due).toBe(T0 + DAY); // Wednesday → Thursday

    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps = (now: number): DealCheckDeps => ({ key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now });
    const q = { customer: CUST, sarraf: SARRAF, rep: REP, usdt: 10n * USDT };
    expect(checkTomanDeal(db, deps(T0 + 2 * DAY), { ...q, direction: "customer-buys" })).toMatchObject({ ok: false, code: "settle-overdue" });
    expect(checkTomanDeal(db, deps(T0 + 2 * DAY), { ...q, direction: "customer-sells" }).ok).toBe(true); // paying out is still fine
    expect(figuresOf(db, REP, S, D, T0 + 2 * DAY)!.stopReceiving).toBe("settle-overdue");
    // The representative sends it (recorded and signed by them): no longer late, even before the sarraf confirms.
    const sent = appendEntries(db, D, REP, REP, [{ kind: "handover-sent", amount: 40n * M, account: acc.id, method: "pol", ref: "h1" }], T0 + 2 * DAY);
    recordLedgerSignature(db, REP, REP, [sent[0].hash], T0, "0x", T0);
    expect(checkTomanDeal(db, deps(T0 + 2 * DAY), { ...q, direction: "customer-buys" }).ok).toBe(true);
    // The debt falls when the receiver confirms.
    cosign(db, sent);
    expect(figuresOf(db, REP, S, D, T0 + 2 * DAY)!).toMatchObject({ held: 50n * M, handingOver: 40n * M, readyToPay: 10n * M });
    cosign(db, appendEntries(db, D, REP, SARRAF, [{ kind: "handover-confirmed", amount: 40n * M, ref: "h1" }], T0 + 2 * DAY));
    expect(figuresOf(db, REP, S, D, T0 + 2 * DAY)!).toMatchObject({ held: 10n * M, handingOver: 0n, readyToPay: 10n * M });
  });

  it("buying the toman with hawala needs no bank transfer", () => {
    const { db } = setup();
    appoint(db);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 29_100_000n, account: acc.id, method: "cash" }], T0));
    const usdt = usdtForTomanAtMid(29_100_000n, 290_000n, 292_000n);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "buy-with-hawala", amount: 29_100_000n, usdt, rate: 291_000n, ref: "hw1" }], T0));
    const f = figuresOf(db, REP, S, D, T0)!;
    expect([f.held, f.accounts[0].sentToday, f.commissionEarned]).toEqual([0n, 0n, 0n]); // no limit used, no commission
  });
});

describe("the one deal check", () => {
  it("no toman deal without a checked name, by the customer's own sarraf", () => {
    const { db, home } = setup();
    const deps: DealCheckDeps = { key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now: T0 };
    const q = { customer: CUST, sarraf: SARRAF, usdt: 100n * USDT, direction: "customer-sells" as const };
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "name-not-checked" });
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara Karimi", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const ok = checkTomanDeal(db, deps, q);
    expect(ok).toMatchObject({ ok: true, name: { name: "Sara Karimi", sarraf: SARRAF, method: "in-person", checkedAt: T0 } });
    // At another sarraf's representative the name still works: it is checked by the customer's own sarraf.
    expect(checkTomanDeal(db, deps, { ...q, sarraf: SARRAF2 }).ok).toBe(true);
    // The customer moves: the old check is void until the new sarraf checks again.
    home.set(CUST, SARRAF2);
    expect(nameStatus(db, CUST, home.get(CUST))).toMatchObject({ checked: false, void: true });
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "name-void" });
    expect(storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF2, name: "Sara Karimi", method: "service", issuedAt: T0 - 5, signature: "0x" }, T0)).toBe("ok");
    expect(checkTomanDeal(db, deps, q).ok).toBe(true);
    // Without the data key nothing goes.
    expect(checkTomanDeal(db, { ...deps, key: null }, q)).toMatchObject({ ok: false, code: "no-data-key" });
  });

  it("the customer's own sarraf must be certified, whoever the representative works for", () => {
    const { db, home } = setup();
    const certified = new Set([SARRAF2]);
    const deps: DealCheckDeps = { key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: (x) => certified.has(x), now: T0 };
    const q = { customer: CUST, sarraf: SARRAF2, usdt: 100n * USDT, direction: "customer-sells" as const };
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "sarraf-not-certified" });
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara Karimi", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "sarraf-not-certified" });
    expect(openDeal(db, deps, q)).toMatchObject({ ok: false, code: "sarraf-not-certified" });
    certified.add(SARRAF);
    expect(checkTomanDeal(db, deps, q).ok).toBe(true);
    // Somebody without a sarraf is asked for the name check first.
    home.delete(CUST);
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "name-void" });
  });

  it("10,000 USDT per deal and 20,000 per customer in any 7 days, buying and selling together", () => {
    const { db, home } = setup();
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps = (now: number): DealCheckDeps => ({ key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now });
    const q = { customer: CUST, sarraf: SARRAF };
    expect(checkTomanDeal(db, deps(T0), { ...q, usdt: 10_001n * USDT, direction: "customer-sells" })).toMatchObject({
      ok: false,
      code: "per-deal",
      most: 10_000n * USDT,
    });
    expect(openDeal(db, deps(T0), { ...q, usdt: 8_000n * USDT, direction: "customer-sells" }).ok).toBe(true);
    const bought = openDeal(db, deps(T0 + DAY), { ...q, usdt: 8_000n * USDT, direction: "customer-buys" });
    expect(bought.ok).toBe(true);
    expect(openDeal(db, deps(T0 + 2 * DAY), { ...q, usdt: 5_000n * USDT, direction: "customer-sells" })).toMatchObject({
      ok: false,
      code: "customer-7d",
      most: 4_000n * USDT,
    });
    // A cancelled deal moved no money and does not count; nor do deals older than 7 days.
    if (bought.ok) setDealStatus(db, bought.deal.id, "cancelled", T0 + DAY);
    expect(checkTomanDeal(db, deps(T0 + 2 * DAY), { ...q, usdt: 5_000n * USDT, direction: "customer-sells" }).ok).toBe(true);
    expect(checkTomanDeal(db, deps(T0 + 7 * DAY + 1), { ...q, usdt: 10_000n * USDT, direction: "customer-sells" }).ok).toBe(true);
  });

  it("checks the representative: this sarraf's, still its shop, not paused", () => {
    const { db, home } = setup();
    storeNameCheck(db, KEY, { member: CUST2, sarraf: SARRAF2, name: "Reza", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps: DealCheckDeps = { key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now: T0 };
    const q = { customer: CUST2, sarraf: SARRAF, rep: REP, usdt: 50n * USDT, direction: "customer-sells" as const };
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "not-a-representative" });
    appoint(db);
    expect(checkTomanDeal(db, deps, q).ok).toBe(true); // another sarraf's customer at this representative
    expect(checkTomanDeal(db, deps, { ...q, sarraf: SARRAF2 })).toMatchObject({ ok: false, code: "representative-not-this-sarrafs" });
    home.set(REP, SARRAF2); // the shop moved to another sarraf
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "representative-not-this-sarrafs" });
    home.set(REP, SARRAF);
    appoint(db, { paused: true }, T0 + 1);
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "representative-paused" });
  });
});

describe("the one card a deal shares", () => {
  it("is validated, kept only as ciphertext, and deleted 12 months after the deal ends", () => {
    expect(luhnOk("6037991234567893")).toBe(true);
    expect(luhnOk("6037991234567892")).toBe(false);
    expect(shebaOk("IR062960000000100324200001")).toBe(true);
    expect(shebaOk("IR062960000000100324200002")).toBe(false);
    const { db, home } = setup();
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps: DealCheckDeps = { key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now: T0 };
    const card = { card: "6037991234567893", holder: "Sara Karimi", sheba: "IR062960000000100324200001" };
    const r = openDeal(db, deps, { customer: CUST, sarraf: SARRAF, usdt: 50n * USDT, direction: "customer-sells", card });
    if (!r.ok) throw new Error(r.code);
    const raw = JSON.stringify(db.prepare("SELECT * FROM toman_deals").all());
    for (const plain of ["6037991234567893", "Sara Karimi", "IR0629600"]) expect(raw).not.toContain(plain);
    expect(dealCard(db, KEY, r.deal.id)).toEqual(card);
    setDealStatus(db, r.deal.id, "ended", T0);
    expect(purgeEnded(db, S, T0 + 300 * DAY)).toBe(0);
    expect(purgeEnded(db, S, T0 + 361 * DAY)).toBe(0); // 12 months are a year, not 360 days
    expect(purgeEnded(db, S, T0 + 366 * DAY)).toBe(1);
    expect(dealCard(db, KEY, r.deal.id)).toBeNull();
  });

  it("the hourly purge never deletes a disputed deal's card, however old", () => {
    const { db, home } = setup();
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps: DealCheckDeps = { key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now: T0 };
    const card = { card: "6037991234567893", holder: "Sara Karimi" };
    const r = openDeal(db, deps, { customer: CUST, sarraf: SARRAF, usdt: 5n * USDT, direction: "customer-sells", card });
    if (!r.ok) throw new Error(r.code);
    setDealStatus(db, r.deal.id, "ended", T0);
    setDealStatus(db, r.deal.id, "disputed", T0 + DAY); // reopened by a dispute: it has not ended
    expect(purgeEnded(db, S, T0 + 5 * 366 * DAY)).toBe(0);
    expect(dealCard(db, KEY, r.deal.id)).toEqual(card);
    // Ended again: the 12 months count from the new end.
    setDealStatus(db, r.deal.id, "ended", T0 + 400 * DAY);
    expect(purgeEnded(db, S, T0 + 700 * DAY)).toBe(0);
    expect(purgeEnded(db, S, T0 + 767 * DAY)).toBe(1);
  });
});

describe("review fixes", () => {
  it("a late representative's own handover record buys at most 48 hours without the sarraf's co-signature", () => {
    const { db, home } = setup();
    appoint(db, { workingAmount: 10n * M });
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    cosign(db, appendEntries(db, D, REP, REP, [{ kind: "receive", amount: 50n * M, account: acc.id, method: "cash" }], T0));
    const asked = requestSettle(db, REP, figuresOf(db, REP, S, D, T0)!, undefined, S, T0);
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps = (now: number): DealCheckDeps => ({ key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now });
    const q = { customer: CUST, sarraf: SARRAF, rep: REP, usdt: 10n * USDT, direction: "customer-buys" as const };
    // A handover that never happened, recorded and signed by the representative alone.
    const fake = appendEntries(db, D, REP, REP, [{ kind: "handover-sent", amount: 40n * M, account: acc.id, method: "pol", ref: "fake" }], asked.due + 60);
    recordLedgerSignature(db, REP, REP, [fake[0].hash], T0, "0x", T0);
    expect(checkTomanDeal(db, deps(asked.due + 3600), q).ok).toBe(true); // within the grace
    const later = asked.due + 49 * 3600;
    expect(checkTomanDeal(db, deps(later), q)).toMatchObject({ ok: false, code: "settle-overdue" });
    expect(figuresOf(db, REP, S, D, later)!).toMatchObject({ stopReceiving: "settle-overdue", settle: { progress: 40n * M, confirmed: 0n, state: "overdue" } });
    // Recording yet another one does not restart the grace.
    const again = appendEntries(db, D, REP, REP, [{ kind: "buy-with-hawala", amount: 40n * M, usdt: 1n, rate: 1n, ref: "fake2" }], later);
    recordLedgerSignature(db, REP, REP, [again[0].hash], later, "0x", later);
    expect(checkTomanDeal(db, deps(later), q)).toMatchObject({ ok: false, code: "settle-overdue" });
    // Once the sarraf co-signs a real one, it is done.
    cosign(db, fake, later);
    expect(figuresOf(db, REP, S, D, later)!.settle).toMatchObject({ confirmed: 40n * M, state: "done" });
    expect(checkTomanDeal(db, deps(later), q).ok).toBe(true);
  });

  it("a side cannot pile up entries that wait for a signature", () => {
    const { db } = setup();
    appoint(db);
    const acc = addAccount(db, REP, { bank: "melli", kind: "business", receives: true, pays: true, hasCard: true, nickname: "" }, T0);
    const one = { kind: "handover-sent" as const, amount: 1n, account: acc.id, method: "pol", ref: "x" };
    const cap = { maxPending: MAX_PENDING_PROPOSALS };
    for (let i = 0; i < MAX_PENDING_PROPOSALS / 10; i++) appendEntries(db, D, REP, REP, Array(10).fill(one), T0, cap);
    expect(() => appendEntries(db, D, REP, REP, [one], T0, cap)).toThrow(EntryRefused);
    expect(entriesOf(db, REP)).toHaveLength(MAX_PENDING_PROPOSALS); // nothing half-written
    // The other side's proposals have their own allowance.
    expect(appendEntries(db, D, REP, SARRAF, [{ kind: "handover-confirmed", amount: 1n, ref: "x" }], T0, cap)).toHaveLength(1);
    // Once signed by both, they no longer wait.
    cosign(db, entriesOf(db, REP).slice(0, 10));
    expect(appendEntries(db, D, REP, REP, Array(10).fill(one), T0, cap)).toHaveLength(10);
    // Server-made payment entries are not capped.
    expect(appendEntries(db, D, REP, REP, [one], T0)).toHaveLength(1);
  });

  it("a branch that has since joined another sarraf no longer works for this one", () => {
    const { db, home } = setup();
    const BRANCH = a(9);
    expect(upsertRep(db, SARRAF, BRANCH, { kind: "branch", ceiling: 2_000n * M, workingAmount: 0n, pays: [], receives: [], commissionBps: 10, paused: false }, T0, T0)).toBe("ok");
    storeNameCheck(db, KEY, { member: CUST, sarraf: SARRAF, name: "Sara", method: "in-person", issuedAt: T0, signature: "0x" }, T0);
    const deps: DealCheckDeps = { key: KEY, settings: S, homeOf: (x) => home.get(x), isCertified: () => true, now: T0 };
    const q = { customer: CUST, sarraf: SARRAF, rep: BRANCH, usdt: 1n * USDT, direction: "customer-sells" as const };
    expect(checkTomanDeal(db, deps, q).ok).toBe(true); // nobody's member: fine
    home.set(BRANCH, SARRAF);
    expect(checkTomanDeal(db, deps, q).ok).toBe(true); // this sarraf's member: fine
    home.set(BRANCH, SARRAF2);
    expect(checkTomanDeal(db, deps, q)).toMatchObject({ ok: false, code: "representative-not-this-sarrafs" });
  });
});
