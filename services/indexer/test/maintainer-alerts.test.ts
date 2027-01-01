// Alerts: urgent at once, every 10 minutes until acknowledged, at most 12;
// routine once a day; durable across restarts; nothing but a type is sent.
import { describe, expect, it } from "vitest";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { createMaintainerAlerter, dailyHour, MAX_ALERTS, type Roles } from "../src/maintainer-alerts.js";
import { acknowledge, getDecision, initMaintainerSchema, outgrown, reconcile, type Wanted } from "../src/maintainer-store.js";
import { createPushService, initPushSchema, saveSubscription, type PushSender } from "../src/push.js";

const T = 1_800_000_000 - (1_800_000_000 % 86_400); // midnight UTC
const H = 3600;
const BOSS = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const APPROVER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const S = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";

type Sent = { to: string; payload: string; opts: { TTL: number; urgency: string; topic?: string } };

function world(o: { path?: string; clock?: { t: number }; sender?: PushSender; roles?: Roles } = {}) {
  const db = openDb(o.path ?? ":memory:");
  initPushSchema(db);
  initMaintainerSchema(db);
  const clock = o.clock ?? { t: T };
  const sent: Sent[] = [];
  const ok: PushSender = async (sub, payload, opts) => (sent.push({ to: sub.endpoint.split("/").pop()!, payload, opts }), { statusCode: 201 });
  const push = createPushService({ db, sender: o.sender ?? ok, now: () => clock.t, backoffMs: [0] });
  const roles = o.roles ?? { maintainer: BOSS, approver: APPROVER };
  const alerter = createMaintainerAlerter({ db, push, roles: () => roles, now: () => clock.t });
  const device = (account: string) =>
    saveSubscription(db, {
      account,
      endpoint: `https://fcm.googleapis.com/fcm/send/${account}`,
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    }, clock.t);
  const want = (wanted: Partial<Wanted>[]) =>
    reconcile(db, [{ judges: () => true, wanted: wanted.map((x) => ({ kind: "health", urgency: "urgent", subject: null, ref: "chain", facts: { amount: "1500000", name: "Golestan" }, dueAt: null, ...x })) }], clock.t, clock.t);
  /** Every minute, as the server does; over hours every 10 minutes, to keep the test short. */
  const run = async (seconds: number) => {
    const step = seconds > H ? 600 : 60;
    for (const end = clock.t + seconds; clock.t < end; clock.t += step) await alerter.tick();
  };
  return { db, clock, sent, push, alerter, device, want, run };
}

describe("urgent", () => {
  it("at once, then every 10 minutes, 12 times and no more; then the daily summary", async () => {
    const w = world();
    w.device(BOSS);
    w.want([{}]);
    await w.alerter.tick();
    expect(w.sent).toHaveLength(1);
    await w.run(600);
    expect(w.sent).toHaveLength(1);
    await w.run(60);
    expect(w.sent).toHaveLength(2);
    await w.run(5 * H);
    expect(w.sent.filter((s) => s.payload.includes("urgent"))).toHaveLength(MAX_ALERTS);
    expect(w.sent).toHaveLength(MAX_ALERTS);
    await w.run(48 * H);
    expect(w.sent.slice(MAX_ALERTS).map((s) => s.payload)).toEqual(Array(w.sent.length - MAX_ALERTS).fill('{"t":"maintainer-daily"}'));
    expect(w.sent.length - MAX_ALERTS).toBe(2);
  });
  it("carries a type and nothing else, and replaces an earlier one still waiting", async () => {
    const w = world();
    w.device(BOSS);
    w.want([{ kind: "order-appeal", subject: S, ref: "7" }]);
    await w.alerter.tick();
    expect(w.sent[0].payload).toBe('{"t":"maintainer-urgent"}');
    expect(w.sent[0].opts).toEqual({ TTL: 86400, urgency: "high", topic: "maintainer-urgent" });
  });
  it("stops when acknowledged, and when closed", async () => {
    const w = world();
    w.device(BOSS);
    w.want([{}]);
    await w.alerter.tick();
    acknowledge(w.db, "health::chain", w.clock.t);
    await w.run(3 * H);
    expect(w.sent).toHaveLength(1);
    w.want([{ ref: "sync" }]);
    await w.alerter.tick();
    expect(w.sent).toHaveLength(2);
    w.want([]);
    await w.run(3 * H);
    expect(w.sent).toHaveLength(2);
  });
  it("many at once make one push; more a minute later another", async () => {
    const w = world();
    w.device(BOSS);
    w.want([{ ref: "a" }, { ref: "b" }, { ref: "c" }]);
    await w.alerter.tick();
    w.want([{ ref: "a" }, { ref: "b" }, { ref: "c" }, { ref: "d" }]);
    await w.alerter.tick();
    expect(w.sent).toHaveLength(1);
    w.clock.t += 60;
    await w.alerter.tick();
    expect(w.sent).toHaveLength(2);
  });
  it("one that comes and goes does not ring more often than one that stays", async () => {
    const w = world();
    w.device(BOSS);
    for (const end = w.clock.t + H; w.clock.t < end; w.clock.t += 60) {
      w.want((w.clock.t / 60) % 2 ? [] : [{}]);
      await w.alerter.tick();
    }
    expect(w.sent.length).toBeLessThanOrEqual(6);
  });
});

describe("routine", () => {
  it("one summary a day, from the chosen hour, while something waits", async () => {
    const w = world();
    w.device(BOSS);
    w.want([{ kind: "cost-claim", urgency: "routine", ref: "1" }, { kind: "cost-claim", urgency: "routine", ref: "2" }]);
    await w.run(6 * H); // opened at midnight
    expect(w.sent).toEqual([]);
    await w.run(60);
    expect(w.sent.map((s) => s.payload)).toEqual(['{"t":"maintainer-daily"}']);
    await w.run(23 * H);
    expect(w.sent).toHaveLength(1);
    await w.run(H);
    expect(w.sent).toHaveLength(2);
    acknowledge(w.db, "cost-claim::1", w.clock.t);
    acknowledge(w.db, "cost-claim::2", w.clock.t);
    await w.run(48 * H);
    expect(w.sent).toHaveLength(2);
  });
  it("the hour setting", () => {
    expect([dailyHour("4"), dailyHour("23"), dailyHour("24"), dailyHour("x"), dailyHour(undefined), dailyHour("")]).toEqual([4, 23, 6, 6, 6, 6]);
  });
});

describe("who hears", () => {
  const business = { kind: "business-check" as const, urgency: "routine" as const, subject: S, ref: "" };
  it("business checks go to the approver only, the rest to the maintainer only", async () => {
    const w = world();
    w.device(BOSS);
    w.device(APPROVER);
    w.want([business]);
    await w.run(7 * H);
    expect(w.sent.map((s) => s.to)).toEqual([APPROVER]);
    w.want([business, {}]);
    await w.alerter.tick();
    expect(w.sent.map((s) => [s.to, s.payload])).toEqual([[APPROVER, '{"t":"maintainer-daily"}'], [BOSS, '{"t":"maintainer-urgent"}']]);
  });
  it("with no approver named, the maintainer hears of them", async () => {
    const w = world({ roles: { maintainer: BOSS, approver: null } });
    w.device(BOSS);
    w.want([business]);
    await w.run(7 * H);
    expect(w.sent.map((s) => s.to)).toEqual([BOSS]);
  });
});

describe("restarts and a push service that is down", () => {
  it("a restart repeats nothing and loses nothing", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "maint-")), "i.db");
    const clock = { t: T };
    const a = world({ path, clock });
    a.device(BOSS);
    a.want([{ kind: "cost-claim", urgency: "routine", ref: "1" }]);
    clock.t += 9 * H; // down at the hour of the summary: it goes out when back
    a.want([{}, { kind: "cost-claim", urgency: "routine", ref: "1" }]);
    await a.alerter.tick();
    expect(a.sent.map((s) => s.payload).sort()).toEqual(['{"t":"maintainer-daily"}', '{"t":"maintainer-urgent"}']);
    a.db.close();

    const b = world({ path, clock });
    await b.alerter.tick();
    b.want([{}, { kind: "cost-claim", urgency: "routine", ref: "1" }]); // the rules run again
    await b.run(540);
    expect(b.sent).toEqual([]);
    await b.run(3 * H);
    expect(b.sent).toHaveLength(MAX_ALERTS - 1);
    b.db.close();
  });
  it("stopped in the middle of a send: it comes 10 minutes later", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "maint-")), "i.db");
    const clock = { t: T };
    const a = world({ path, clock, sender: () => new Promise(() => {}) }); // never answers
    a.device(BOSS);
    a.want([{}]);
    void a.alerter.tick();
    await new Promise((r) => setTimeout(r, 20));
    a.db.close();
    const b = world({ path, clock });
    await b.alerter.tick();
    expect(b.sent).toHaveLength(0);
    clock.t += 600;
    await b.alerter.tick();
    expect(b.sent).toHaveLength(1);
    b.db.close();
  });
  it("alerts that reached no device are not counted", async () => {
    let down = true;
    let arrived = 0;
    const w = world({ sender: async () => { if (down) throw new Error("timeout"); arrived++; return { statusCode: 201 }; } });
    w.want([{}]);
    await w.run(3 * H); // no device signed up
    w.device(BOSS);
    await w.run(3 * H); // FCM unreachable
    expect((w.db.prepare("SELECT alerts FROM maintainer_decisions").get() as { alerts: number }).alerts).toBe(0);
    down = false;
    await w.run(4 * H);
    expect(arrived).toBeGreaterThanOrEqual(MAX_ALERTS);
    expect((w.db.prepare("SELECT alerts FROM maintainer_decisions").get() as { alerts: number }).alerts).toBe(MAX_ALERTS);
  });
});

describe("a watched pattern", () => {
  const ID = `suspicious:${S}:redeem-burst`;
  const burst = (amount: string, sharePct: string) => ({ kind: "suspicious" as const, subject: S, ref: "redeem-burst", facts: { amount, sharePct } });
  function watched() {
    const w = world();
    w.device(BOSS);
    const see = (wanted: Partial<Wanted>[]) =>
      reconcile(w.db, [{ judges: () => true, untilSeen: true, wanted: wanted as Wanted[] }], w.clock.t, w.clock.t);
    const found = (amount: string, sharePct: string) => see([{ ...burst(amount, sharePct), urgency: "urgent", dueAt: null }]);
    const urgent = () => w.sent.filter((s) => s.payload.includes("urgent")).length;
    return { ...w, over: () => see([]), found, urgent };
  }

  it("that returns after it was over alerts afresh, even if nobody acknowledged the first", async () => {
    const w = watched();
    w.found("100", "40");
    await w.run(5 * H);
    expect(w.urgent()).toBe(MAX_ALERTS);
    w.over();
    expect(getDecision(w.db, ID)).toMatchObject({ closedAt: null }); // still shown
    w.found("100", "40");
    await w.run(5 * H);
    expect(w.urgent()).toBe(2 * MAX_ALERTS);
  });

  it("that doubles after it was seen is news; one that stays or grows a little is not", async () => {
    const w = watched();
    w.found("100", "30");
    await w.alerter.tick();
    acknowledge(w.db, ID, w.clock.t);
    for (const [amount, share] of [["100", "30"], ["199", "50"], ["60", "30"]]) w.found(amount, share);
    await w.run(H);
    expect(w.urgent()).toBe(1);
    w.found("200", "50");
    expect(getDecision(w.db, ID)).toMatchObject({ acknowledgedAt: null });
    await w.run(60);
    expect(w.urgent()).toBe(2);
    acknowledge(w.db, ID, w.clock.t);
    w.found("399", "60"); // measured from what was seen last
    await w.run(H);
    expect(w.urgent()).toBe(2);
  });

  it("is news too when half of what was left has gone", () => {
    expect(outgrown({ amount: "60", sharePct: "60" }, { amount: "79", sharePct: "79" })).toBe(false);
    expect(outgrown({ amount: "60", sharePct: "60" }, { amount: "80", sharePct: "80" })).toBe(true);
    expect(outgrown({ amount: "100", sharePct: "100" }, { amount: "100", sharePct: "100" })).toBe(false);
    expect(outgrown({ wei: "10", accounts: "1" }, { wei: "11", accounts: "9" })).toBe(false); // gas is measured in gas
    expect(outgrown({ accounts: "50" }, { accounts: "100" })).toBe(true);
    expect(outgrown({}, {})).toBe(false);
  });

  it("a database from before this keeps its decisions", () => {
    const db = openDb(":memory:");
    initMaintainerSchema(db);
    db.exec("ALTER TABLE maintainer_decisions DROP COLUMN ended_at; ALTER TABLE maintainer_decisions DROP COLUMN known_facts");
    db.prepare("INSERT INTO maintainer_decisions (id, kind, urgency, subject, ref, facts, opened_at, acknowledged_at) VALUES (?, 'suspicious', 'urgent', ?, 'redeem-burst', ?, 1, 2)").run(ID, S, '{"amount":"100","sharePct":"30"}');
    initMaintainerSchema(db);
    initMaintainerSchema(db);
    const see = (amount: string) => reconcile(db, [{ judges: () => true, untilSeen: true, wanted: [{ ...burst(amount, "30"), urgency: "urgent", dueAt: null }] }], T, T);
    see("150");
    expect(getDecision(db, ID)).toMatchObject({ acknowledgedAt: 2, facts: { amount: "150" } });
  });
});

describe("whether alerts arrive", () => {
  it.each([401, 403, 410])("one no device took (%i) is not counted, and says so until one arrives", async (statusCode) => {
    let refuse = true;
    const w = world({ sender: async () => { if (refuse) throw Object.assign(new Error("no"), { statusCode }); return { statusCode: 201 }; } });
    w.device(BOSS);
    expect(w.alerter.arriving()).toBeNull();
    w.want([{}]);
    await w.run(3 * H);
    expect(w.db.prepare("SELECT alerts FROM maintainer_decisions").get()).toEqual({ alerts: 0 });
    expect(w.alerter.arriving()).toBe(false);
    refuse = false;
    w.device(BOSS);
    await w.run(660);
    expect(w.alerter.arriving()).toBe(true);
  });
});
