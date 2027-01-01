// Every rule of the maintainer app: what opens a decision, what closes it, and
// what must leave it alone.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionId } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { optional } from "../src/maintainer.js";
import { appealRule, businessRules, costClaimRule, gasRule, healthRule, suspiciousRule, VOTED_DOWN_SHOWN_S, type ClaimState, type GasReading } from "../src/maintainer-decisions.js";
import { acknowledge, addEvidence, getDecision, initMaintainerSchema, listDecisions, openIds, reconcile, type RuleResult, type Wanted } from "../src/maintainer-store.js";
import { suspiciousInput, type SuspiciousInput } from "../src/maintainer-suspicious.js";
import type { IndexedEvent } from "../src/types.js";

const DAY = 86_400;
const T = 1_800_000_000;
const S = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const BUYER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const SHOP = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const BOSS = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";

let n = 0;
const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>, blockTime: number): IndexedEvent => ({
  contract, event, args, blockTime, blockNumber: ++n, logIndex: 0, txHash: `0x${n.toString(16)}`,
});
const reg = (event: string, t: number, args: Record<string, string> = {}) => ev("sarrafRegistry", event, { sarraf: S, ...args }, t);
const deposit = (amount: string, t: number) => ev("reservePool", "Deposited", { sarraf: S, amount }, t);
const redeem = (amount: string, t: number) => ev("reservePool", "Redeemed", { sarraf: S, holder: S, amount, fee: "0" }, t);
const FLOOR = "5000000000";

const check = (events: IndexedEvent[], now = T, open = new Set<string>()) => businessRules(events, now, open)[0].wanted;
const recheck = (events: IndexedEvent[], now = T) => businessRules(events, now, new Set())[1].wanted;

describe("business-check", () => {
  it("opens when an unchecked sarraf backs the minimum, not below it", () => {
    expect(check([deposit("4999999999", T - 60)])).toEqual([]);
    expect(check([deposit(FLOOR, T - 60)])).toMatchObject([
      { kind: "business-check", subject: S, ref: "", urgency: "routine", dueAt: null, facts: { backing: FLOOR, minimum: FLOOR } },
    ]);
  });
  it("has the public name if there is one", () => {
    expect(businessRules([deposit(FLOOR, T)], T, new Set(), () => "Golestan")[0].wanted[0].facts.name).toBe("Golestan");
  });
  it("opens for sent details at any deposit, once for both reasons; not for an account that never deposited", () => {
    const sent = (events: IndexedEvent[], o: object | null = {}, open = new Set<string>()) =>
      businessRules(events, T, open, undefined, o && [{ sarraf: S, ref: "details-1", changedAt: T - 5, deleted: false, ...o }])[0];
    expect(sent([]).wanted).toEqual([]);
    expect(sent([deposit("1000000", T - 60)]).wanted).toMatchObject([{ kind: "business-check", subject: S, ref: "details-1", facts: { backing: "1000000", minimum: FLOOR, changedAt: String(T - 5) } }]);
    const rich = [deposit(FLOOR, T - 60)];
    expect(sent(rich).wanted.map((w) => w.ref)).toEqual(["details-1"]);
    // Deleted: only the deposit counts.
    expect(sent(rich, { deleted: true }).wanted.map((w) => w.ref)).toEqual([""]);
    expect(sent([deposit("1000000", T - 60)], { deleted: true }).wanted).toEqual([]);
    // Unreadable: nothing opens beside what is there, and nothing closes.
    const d = { kind: "business-check" as const, subject: S, ref: "details-1" };
    expect([sent(rich, null).wanted, sent(rich, null).judges(d), sent(rich).judges(d)]).toEqual([[], false, true]);
  });
  it("closes on approval; a suspended or certified sarraf has none", () => {
    expect(check([deposit(FLOOR, T - 60), reg("BusinessApproved", T - 30, { at: String(T - 30) })])).toEqual([]);
    expect(check([deposit(FLOOR, T - 60), reg("Certified", T - 30)])).toEqual([]);
    expect(check([deposit(FLOOR, T - 60), reg("SuspensionAnnounced", T - 50, { from: String(T - 1), reason: "x" })])).toEqual([]);
    expect(check([deposit(FLOOR, T - 60), reg("SuspensionAnnounced", T - 50, { from: String(T + 1), reason: "x" })])).toHaveLength(1);
  });
  it("once open it stays down to 90% of the minimum, then closes", () => {
    const open = new Set([decisionId("business-check", S, "")]);
    const at = (left: string) => [deposit(FLOOR, T - 60), redeem((BigInt(FLOOR) - BigInt(left)).toString(), T - 30)];
    expect(check(at("4500000000"), T, open)).toHaveLength(1);
    expect(check(at("4500000000"))).toEqual([]);
    expect(check(at("4499999999"), T, open)).toEqual([]);
  });
  it("a withdrawn approval asks again only after a new deposit", () => {
    const e = [
      deposit("9000000000", T - 90 * DAY),
      reg("BusinessApproved", T - 80 * DAY, { at: String(T - 80 * DAY) }),
      reg("BusinessApprovalWithdrawn", T - 20 * DAY, { from: String(T - 13 * DAY), reason: "closed" }),
    ];
    expect(check(e, T - 15 * DAY)).toEqual([]); // the notice runs: still approved
    expect(check(e)).toEqual([]);
    expect(check([...e, deposit("1000000", T - DAY)])).toHaveLength(1);
  });
});

describe("business-recheck", () => {
  it("opens when the approval is a year old, closes when it is renewed or withdrawn", () => {
    const at = T - 365 * DAY;
    const e = [reg("BusinessApproved", at, { at: String(at) })];
    expect(recheck(e, T - 1)).toEqual([]);
    expect(recheck(e)).toMatchObject([{ kind: "business-recheck", subject: S, ref: "", facts: { approvedAt: String(at) } }]);
    expect(recheck([...e, reg("BusinessApproved", T, { at: String(T) })])).toEqual([]);
    expect(recheck([...e, reg("BusinessApprovalWithdrawn", T, { from: String(T + 7 * DAY), reason: "x" })])).toEqual([]);
  });
  it("opens for every change of the business details after the approval", () => {
    const e = [reg("BusinessApproved", T - DAY, { at: String(T - DAY) })];
    const change = (o: object = {}) => [{ sarraf: S, ref: "details-3", changedAt: T - 5, deleted: false, ...o }];
    const rule = (events: IndexedEvent[], c: ReturnType<typeof change> | null) => businessRules(events, T, new Set(), () => "Golestan", c)[1];
    expect(rule(e, []).wanted).toEqual([]);
    expect(rule(e, change()).wanted).toEqual([
      { kind: "business-recheck", urgency: "routine", subject: S, ref: "details-3", dueAt: null, facts: { name: "Golestan", approvedAt: String(T - DAY), changedAt: String(T - 5), deleted: "0" } },
    ]);
    expect(rule(e, change({ deleted: true })).wanted[0].facts.deleted).toBe("1");
    // Once for both reasons; and during the notice of a withdrawal, due before it ends.
    const old = [reg("BusinessApproved", T - 400 * DAY, { at: String(T - 400 * DAY) })];
    expect(rule(old, change()).wanted.map((w) => w.ref)).toEqual(["details-3"]);
    expect(rule([...e, reg("BusinessApprovalWithdrawn", T - 9, { from: String(T + 7 * DAY), reason: "x" })], change()).wanted).toMatchObject([{ ref: "details-3", dueAt: T + 7 * DAY }]);
    // Unreadable: nothing is judged.
    const d = { kind: "business-recheck" as const, subject: S, ref: "details-3" };
    expect([rule(e, []).judges(d), rule(e, null).judges(d)]).toEqual([true, false]);
  });
});

describe("order-appeal", () => {
  const paid = ev("shopEscrow", "OrderPaid", { id: "7", buyer: BUYER, shop: SHOP, sarraf: S, trancheId: "1", amount: "1500000", shipDays: "3", detailsHash: "0x01" }, T);
  const status = (code: number, by: string, t: number, toBuyer = "0") => ev("shopEscrow", "OrderStatus", { id: "7", status: String(code), by, toBuyer, ref: "0x02" }, t);
  const certified = reg("Certified", T - DAY);

  it("an appeal opens it, routine, urgent in the last 3 days, closed by the ruling", () => {
    const e = [certified, paid, status(7, BUYER, T), status(8, S, T, "500000"), status(9, SHOP, T, "500000")];
    expect(appealRule(e, T, BOSS).wanted).toEqual([
      { kind: "order-appeal", urgency: "routine", subject: SHOP, ref: "7", dueAt: T + 30 * DAY, facts: { stage: "appealed", amount: "1500000", toBuyer: "500000", sarraf: S } },
    ]);
    expect(appealRule(e, T + 27 * DAY - 1, BOSS).wanted[0].urgency).toBe("routine");
    expect(appealRule(e, T + 27 * DAY, BOSS).wanted[0].urgency).toBe("urgent");
    // past the deadline it is still open until the chain closes the order
    expect(appealRule(e, T + 31 * DAY, BOSS).wanted).toHaveLength(1);
    expect(appealRule([...e, ev("shopEscrow", "OrderClosed", { id: "7", toBuyer: "0", toShop: "1500000" }, T + DAY)], T + DAY, BOSS).wanted).toEqual([]);
  });
  it("a dispute is the sarraf's for 7 days; the maintainer's when it cannot or did not judge", () => {
    const e = [certified, paid, status(7, BUYER, T)];
    expect(appealRule(e, T + 7 * DAY - 1, BOSS).wanted).toEqual([]);
    expect(appealRule(e, T + 7 * DAY, BOSS).wanted).toMatchObject([{ facts: { stage: "unjudged" }, dueAt: T + 37 * DAY }]);
    expect(appealRule([paid, status(7, BUYER, T)], T + 1, BOSS).wanted).toHaveLength(1); // not certified
    expect(appealRule([...e, reg("SuspensionAnnounced", T, { from: String(T + 1), reason: "x" })], T + 1, BOSS).wanted).toHaveLength(1);
  });
});

describe("cost-claim", () => {
  const claim = (id: number, o: Partial<ClaimState> = {}): ClaimState => ({ id, amount: 100n, paid: 0n, endsAt: T, rejected: false, ...o });
  const shown = (claims: ClaimState[], funds: bigint, now = T) => costClaimRule(claims, funds, now).wanted.map((w) => [w.ref, w.facts.state, w.facts.payable]);

  it("opens after the 7 days, for what the funds cover, oldest first", () => {
    const c = [claim(0), claim(1), claim(2, { endsAt: T + 1 })];
    expect(shown(c, 1000n, T - 1)).toEqual([]);
    expect(shown(c, 150n)).toEqual([["0", "payable", "100"], ["1", "payable", "50"]]);
    expect(shown(c, 0n)).toEqual([]);
    expect(costClaimRule([claim(0, { paid: 40n })], 1000n, T).wanted).toMatchObject([
      { kind: "cost-claim", urgency: "routine", subject: null, dueAt: null, facts: { amount: "100", paid: "40", payable: "60" } },
    ]);
  });
  it("a claim voted down is shown for 30 days, and its money goes to the next", () => {
    const c = [claim(0, { rejected: true }), claim(1)];
    expect(shown(c, 100n)).toEqual([["0", "voted-down", "0"], ["1", "payable", "100"]]);
    expect(shown(c, 100n, T + VOTED_DOWN_SHOWN_S - 1)).toHaveLength(2);
    expect(shown(c, 100n, T + VOTED_DOWN_SHOWN_S)).toEqual([["1", "payable", "100"]]);
    expect(shown([claim(0, { rejected: true, endsAt: T + 1 })], 100n)).toEqual([]); // the vote still runs
  });
});

describe("gas-low", () => {
  const g = (balance: bigint | null, burnPerDay = 0n): GasReading => ({ role: "paymaster", address: S, balance, minimum: 100n, burnPerDay });
  const none = new Set<string>();
  const was = new Set([decisionId("gas-low", S, "paymaster")]);

  it("low under the minimum or 7 days of use; urgent under a quarter or 2 days", () => {
    expect(gasRule([g(100n)], none).wanted).toEqual([]);
    expect(gasRule([g(99n)], none).wanted).toMatchObject([{ urgency: "routine", subject: S, ref: "paymaster", facts: { balance: "99" } }]);
    expect(gasRule([g(24n)], none).wanted[0].urgency).toBe("urgent");
    expect(gasRule([g(699n, 100n)], none).wanted[0].urgency).toBe("routine");
    expect(gasRule([g(700n, 100n)], none).wanted).toEqual([]);
    expect(gasRule([g(199n, 100n)], none).wanted[0].urgency).toBe("urgent");
  });
  it("stays open until a quarter above the line", () => {
    expect(gasRule([g(124n)], was).wanted).toHaveLength(1);
    expect(gasRule([g(125n)], was).wanted).toEqual([]);
  });
  it("a failed read judges nothing; an address no longer used is closed", () => {
    const d = { kind: "gas-low" as const, subject: S, ref: "paymaster" };
    expect(gasRule([g(null)], was).judges(d)).toBe(false);
    expect(gasRule([], was).judges(d)).toBe(true);
  });
});

describe("suspicious", () => {
  const none = suspiciousInput([], [], T);
  const find = (o: object = {}) => () => [{ rule: "burst", subject: S as string | null, facts: {} as Record<string, string>, ...o }];
  it("one urgent decision per finding, named by the rule; facts are bounded", () => {
    const r = suspiciousRule(find({ subject: S.toUpperCase().replace("0X", "0x"), facts: { long: "x".repeat(999) } }), none);
    expect(r.wanted).toMatchObject([{ kind: "suspicious", urgency: "urgent", subject: S, ref: "burst" }]);
    expect(r.wanted[0].facts.long).toHaveLength(200);
    expect(r.judges({ kind: "suspicious", subject: null, ref: "other" })).toBe(true);
    expect(r.judges({ kind: "health", subject: null, ref: "burst" })).toBe(false);
  });
  it("gives the rules the log, what each sarraf holds now and the refused judges", () => {
    let got: SuspiciousInput | undefined;
    const e = [deposit("9", T - 99 * DAY), redeem("2", T)];
    const refusals = [{ dealId: "4", by: BUYER, refused: SHOP, at: T - 5 }];
    suspiciousRule((i) => ((got = i), []), suspiciousInput(e, refusals, T));
    expect(got).toEqual({ events: e, now: T, backing: new Map([[S, 7n]]), refusals });
  });
  it("with part of the input missing it opens, and closes nothing", () => {
    const r = suspiciousRule(find(), none, false);
    expect(r.wanted).toHaveLength(1);
    expect(r.judges({ kind: "suspicious", subject: null, ref: "other" })).toBe(false);
  });
  it("a malformed finding is an error", () => {
    expect(() => suspiciousRule(find({ subject: "nobody" }), none)).toThrow();
    expect(() => suspiciousRule(find({ rule: "Bad name" }), none)).toThrow();
  });
  it("a module that is not there is fine; one that cannot be used is broken, not silent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rules-"));
    const said: string[] = [];
    const load = (name: string, body?: string) => {
      if (body !== undefined) writeFileSync(join(dir, name), body);
      return optional(pathToFileURL(join(dir, name)), "findSuspicious", (m) => said.push(m));
    };
    expect(await load("none.mjs")).toBeUndefined();
    expect(await load("a.mjs", `export const findSuspicious = () => []`)).toBeTypeOf("function");
    expect(said).toEqual([]);
    expect(await load("b.mjs", `export const other = 1`)).toBe("broken");
    expect(await load("c.mjs", `throw new Error("no")`)).toBe("broken");
    expect(said).toHaveLength(2);
  });
});

describe("health", () => {
  it("down opens, up and gone close, unknown leaves it", () => {
    const r = healthRule({ chain: { health: "down", facts: { since: "1" } }, sync: { health: "unknown" }, app: { health: "up" } });
    expect(r.wanted).toMatchObject([{ kind: "health", urgency: "urgent", subject: null, ref: "chain", facts: { since: "1" } }]);
    const j = (ref: string) => r.judges({ kind: "health", subject: null, ref });
    expect([j("sync"), j("app"), j("gone")]).toEqual([false, true, true]);
  });
});

describe("reconcile", () => {
  const w = (o: Partial<Wanted> = {}): Wanted => ({ kind: "gas-low", urgency: "routine", subject: S, ref: "x", facts: { a: "1" }, dueAt: null, ...o });
  const pass = (wanted: Wanted[], o: Partial<RuleResult> = {}): RuleResult => ({ judges: (d) => d.kind === "gas-low", wanted, ...o });
  const id = decisionId("gas-low", S, "x");
  const fresh = () => { const db = openDb(":memory:"); initMaintainerSchema(db); return db; };
  const proof = { check: "website-live", verdict: "ok" as const, found: "x", checkedAt: T };

  it("same situation, same decision: facts move on, evidence stays", () => {
    const db = fresh();
    expect(reconcile(db, [pass([w()])], T, T)).toEqual({ opened: 1, closed: 0 });
    addEvidence(db, id, [proof], "approve");
    expect(reconcile(db, [pass([w({ facts: { a: "2" } })])], T + 5, T + 5)).toEqual({ opened: 0, closed: 0 });
    expect(getDecision(db, id)).toMatchObject({ openedAt: T, facts: { a: "2" }, evidence: [proof], recommendation: "approve" });
  });
  it("closes only what the rule judged", () => {
    const db = fresh();
    reconcile(db, [pass([w(), w({ kind: "health", subject: null, ref: "chain" })])], T, T);
    reconcile(db, [], T + 1, T + 1);
    expect(openIds(db).size).toBe(2);
    reconcile(db, [pass([])], T + 2, T + 2);
    expect([...openIds(db)]).toEqual(["health::chain"]);
    expect(listDecisions(db, "closed", ["gas-low"])).toMatchObject([{ id, closedAt: T + 2 }]);
  });
  it("coming back reopens it unseen, without the old evidence, and not louder", () => {
    const db = fresh();
    reconcile(db, [pass([w()])], T, T);
    addEvidence(db, id, [proof], "approve");
    acknowledge(db, id, T + 1);
    db.prepare("UPDATE maintainer_decisions SET alerts = 3, next_alert = ?").run(T + 600);
    reconcile(db, [pass([])], T + 2, T + 2);
    reconcile(db, [pass([w()])], T + 3, T + 3);
    expect(getDecision(db, id)).toMatchObject({ openedAt: T + 3, closedAt: null, acknowledgedAt: null, evidence: [], recommendation: null });
    expect(db.prepare("SELECT alerts, next_alert FROM maintainer_decisions").get()).toEqual({ alerts: 0, next_alert: T + 600 });
  });
  it("becoming urgent is news even to who saw it", () => {
    const db = fresh();
    reconcile(db, [pass([w()])], T, T);
    acknowledge(db, id, T + 1);
    reconcile(db, [pass([w({ urgency: "urgent" })])], T + 2, T + 2);
    expect(getDecision(db, id)).toMatchObject({ urgency: "urgent", acknowledgedAt: null, openedAt: T });
    acknowledge(db, id, T + 3);
    reconcile(db, [pass([w({ urgency: "urgent" })])], T + 4, T + 4);
    expect(getDecision(db, id)!.acknowledgedAt).toBe(T + 3);
  });
  it("a pattern that ended stays until somebody saw it", () => {
    const db = fresh();
    reconcile(db, [pass([w()], { untilSeen: true })], T, T);
    reconcile(db, [pass([], { untilSeen: true })], T + 1, T + 1);
    expect(openIds(db).size).toBe(1);
    acknowledge(db, id, T + 2);
    reconcile(db, [pass([], { untilSeen: true })], T + 3, T + 3);
    expect(openIds(db).size).toBe(0);
  });
  it("lists urgent first, then the nearest deadline", () => {
    const db = fresh();
    reconcile(db, [pass([w({ ref: "a" }), w({ ref: "b", dueAt: T + 9 }), w({ ref: "c", dueAt: T + 5 }), w({ ref: "d", urgency: "urgent" })])], T, T);
    expect(listDecisions(db, "open", ["gas-low"]).map((d) => d.ref)).toEqual(["d", "c", "b", "a"]);
  });
});
