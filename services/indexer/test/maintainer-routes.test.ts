// Who may read, acknowledge and add evidence; what evidence may hold; and the
// whole path from indexed events to a closed decision.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { decisionId, type MaintainerDecision } from "@dovizir/sdk";
import { openDb, setLastBlock, upsertEvents } from "../src/db.js";
import { mountMaintainer, type GasSource, type MaintainerDeps } from "../src/maintainer.js";
import type { MaintainerChain } from "../src/maintainer-chain.js";
import type { RefusalChain } from "../src/maintainer-refusals.js";
import { collectorFrom, collectorOf } from "../src/maintainer-routes.js";
import { initMaintainerSchema, reconcile, type Wanted } from "../src/maintainer-store.js";
import { redactErrorReplies } from "../src/redact.js";
import type { IndexedEvent } from "../src/types.js";

const T = 1_800_000_000;
const DAY = 86_400;
const BOSS = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const APPROVER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const STRANGER = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const S = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const GUARD = "0x3333333333333333333333333333333333333333";
const TOKEN = "c".repeat(48);
const CHECK = decisionId("business-check", S, "");
const DOWN = decisionId("health", null, "chain");

type Over = Omit<Partial<MaintainerDeps>, "chain"> & { chain?: Partial<MaintainerChain> };

function setup(o: Over = {}) {
  const clock = { t: T };
  const db = o.db ?? openDb(":memory:");
  const app = Fastify();
  redactErrorReplies(app);
  const logs: string[] = [];
  const service = mountMaintainer(app, {
    startBlock: 0n,
    reader: (req) => (req.headers["x-who"] as string) ?? null,
    maintainer: async () => BOSS,
    guard: GUARD,
    gas: () => [],
    collector: collectorOf(TOKEN),
    now: () => clock.t,
    log: (m) => logs.push(m),
    ...o,
    db,
    chain: { head: async () => 0n, headTime: async () => clock.t, approver: async () => APPROVER, claims: null, ...o.chain },
  });
  const seed = (wanted: Partial<Wanted>[] = [{ kind: "business-check", subject: S, ref: "" }, { kind: "health", urgency: "urgent", ref: "chain" }]) => {
    initMaintainerSchema(db);
    reconcile(db, [{ judges: () => true, wanted: wanted.map((w) => ({ kind: "health", urgency: "routine", subject: null, ref: "", facts: {}, dueAt: null, ...w })) }], T, T);
  };
  const get = (who?: string, state = "") => app.inject({ url: `/maintainer/decisions${state}`, headers: who ? { "x-who": who } : {} });
  const ack = (id: string, who?: string) => app.inject({ method: "POST", url: `/maintainer/decisions/${encodeURIComponent(id)}/ack`, headers: who ? { "x-who": who } : {} });
  const post = (id: string, body: unknown, token: string | null = TOKEN, headers = {}) =>
    app.inject({ method: "POST", url: `/maintainer/decisions/${encodeURIComponent(id)}/evidence`, payload: body as object, headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers } });
  const ids = async (who = BOSS, state = "") => ((await get(who, state)).json().decisions as MaintainerDecision[]).map((d) => d.id);
  /** With the collector's token and no session. */
  const collect = (path = "", method: "GET" | "POST" = "GET") => app.inject({ method, url: `/maintainer/decisions${path}`, headers: { authorization: `Bearer ${TOKEN}` } });
  return { app, db, clock, service, logs, seed, get, ack, post, ids, collect };
}
/** One open decision of every kind. */
const EVERY: Partial<Wanted>[] = [
  { kind: "business-check", subject: S, ref: "", facts: { backing: "5000000000", name: "Golestan" } },
  { kind: "business-recheck", subject: STRANGER, ref: "" },
  { kind: "order-appeal", urgency: "urgent", subject: S, ref: "7", facts: { amount: "1500000", secret: "appeal" } },
  { kind: "cost-claim", ref: "3", facts: { amount: "99", secret: "claim" } },
  { kind: "gas-low", subject: BOSS, ref: "executor", facts: { secret: "gas" } },
  { kind: "suspicious", urgency: "urgent", subject: S, ref: "redeem-burst", facts: { secret: "burst" } },
  { kind: "health", urgency: "urgent", ref: "chain", facts: { secret: "down" } },
];
const item = (o: object = {}) => ({ check: "website-live", verdict: "ok", found: "open", checkedAt: T, ...o });
const body = (...evidence: object[]) => ({ evidence, recommendation: null });

describe("reading", () => {
  it("nobody but the two roles; the approver sees only business checks", async () => {
    const w = setup();
    w.seed();
    expect((await w.get()).statusCode).toBe(401);
    expect((await w.get(STRANGER)).statusCode).toBe(403);
    expect((await w.get(S)).statusCode).toBe(403); // nor the sarraf it is about
    expect(await w.ids(BOSS)).toEqual([DOWN, CHECK]);
    expect(await w.ids(APPROVER)).toEqual([CHECK]);
    const r = await w.get(BOSS);
    expect(r.json().now).toBe(T);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
  });
  it("holds facts only: nothing to sign, no call to send", async () => {
    const w = setup();
    w.seed(EVERY);
    const keys = new Set<string>();
    JSON.parse((await w.get(BOSS)).body, (k, v) => (keys.add(k), v));
    for (const k of ["to", "data", "calldata", "call", "tx", "signature", "value", "abi", "functionName"]) expect(keys).not.toContain(k);
  });
  it("open and closed; any other state is refused", async () => {
    const w = setup();
    w.seed();
    w.seed([{ kind: "business-check", subject: S, ref: "" }]);
    expect(await w.ids(BOSS, "?state=open")).toEqual([CHECK]);
    expect(await w.ids(BOSS, "?state=closed")).toEqual([DOWN]);
    expect(await w.ids(APPROVER, "?state=closed")).toEqual([]);
    expect((await w.get(BOSS, "?state=all")).statusCode).toBe(400);
  });
  it("with the chain unreachable nobody is let in on a remembered role", async () => {
    let up = true;
    const fail = <T,>(v: T) => async () => { if (!up) throw new Error("rpc https://rpc/KEY"); return v; };
    const w = setup({ maintainer: fail(BOSS), chain: { approver: fail(APPROVER) } });
    w.seed();
    expect((await w.get(APPROVER)).statusCode).toBe(200);
    up = false;
    w.clock.t += 60;
    for (const who of [BOSS, APPROVER, STRANGER]) {
      const r = await w.get(who);
      expect(r.statusCode).toBe(503);
      expect(r.body).not.toContain("KEY");
    }
  });
  it("a replaced approver is out within seconds", async () => {
    let approver = APPROVER;
    const w = setup({ chain: { approver: async () => approver } });
    w.seed();
    expect((await w.get(APPROVER)).statusCode).toBe(200);
    approver = STRANGER;
    w.clock.t += 11;
    expect((await w.get(APPROVER)).statusCode).toBe(403);
    expect((await w.get(STRANGER)).statusCode).toBe(200);
  });
});

describe("the collector's token", () => {
  const business = ["business-check", "business-recheck"];
  const kinds = (d: MaintainerDecision[]) => d.map((x) => x.kind).sort();

  it("reads the open business checks and no other kind", async () => {
    const w = setup();
    w.seed(EVERY);
    expect(await w.ids(BOSS)).toHaveLength(EVERY.length);
    for (const path of ["", "?state=open"]) {
      const r = await w.collect(path);
      expect(r.statusCode).toBe(200);
      expect(kinds(r.json().decisions)).toEqual(business);
      expect(r.body).not.toMatch(/secret|order-appeal|cost-claim|gas-low|suspicious|health/);
      expect(r.headers["cache-control"]).toBe("no-store");
    }
    w.seed([]); // all closed
    expect((await w.collect()).json().decisions).toEqual([]);
    for (const path of ["?state=closed", "?state=all"]) expect((await w.collect(path)).statusCode).toBe(403);
  });
  it("acknowledges nothing and adds evidence to no other kind", async () => {
    const w = setup();
    w.seed(EVERY);
    const before = (await w.get(BOSS)).json().decisions as MaintainerDecision[];
    for (const d of before) {
      expect((await w.collect(`/${encodeURIComponent(d.id)}/ack`, "POST")).statusCode).toBe(401);
      expect((await w.post(d.id, body(item()))).statusCode, d.kind).toBe(business.includes(d.kind) ? 200 : 404);
    }
    const after = (await w.get(BOSS)).json().decisions as MaintainerDecision[];
    // Evidence on the two, and not another field of any of them.
    expect(after.map((d) => ({ ...d, evidence: [] }))).toEqual(before);
    expect(kinds(after.filter((d) => d.evidence.length))).toEqual(business);
  });
  it("is no session, and a session is no collector's token", async () => {
    const w = setup({ reader: (req) => (req.headers.authorization === "Bearer session-of-boss" ? BOSS : null) });
    w.seed(EVERY);
    const as = (authorization: string) => w.app.inject({ url: "/maintainer/decisions", headers: { authorization } });
    for (let i = 0; i < 20; i++) expect((await as("Bearer session-of-boss")).json().decisions).toHaveLength(EVERY.length);
    for (const t of [TOKEN.slice(0, -1), `${TOKEN}c`, ` ${TOKEN}`, TOKEN.toUpperCase()]) expect((await as(`Bearer ${t}`)).statusCode).toBe(401);
    for (const t of [TOKEN, `Basic ${TOKEN}`, `bearer ${TOKEN}`]) expect((await as(t)).statusCode).toBe(401);
    expect((await w.post(CHECK, body(item()), "session-of-boss")).statusCode).toBe(401);
  });
  it("is off when its setting is unset or too short, which is said without the token", async () => {
    const said: string[] = [];
    const from = (setting?: string) => collectorFrom(setting, (m) => said.push(m));
    const ask = (authorization?: string) => ({ headers: { authorization } });
    expect(from(`${TOKEN}\n`)!(ask(`Bearer ${TOKEN}`))).toBe(true);
    for (const wrong of [undefined, TOKEN, "Bearer ", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`]) expect(from(TOKEN)!(ask(wrong))).toBe(false);
    expect([from(), from(""), from("  ")]).toEqual([undefined, undefined, undefined]);
    expect(said).toEqual([]);
    expect(from("c".repeat(31))).toBeUndefined();
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain("ccc");

    const w = setup({ collector: undefined });
    w.seed(EVERY);
    for (const authorization of [`Bearer ${TOKEN}`, "Bearer ", "Bearer undefined"])
      expect((await w.app.inject({ url: "/maintainer/decisions", headers: { authorization } })).statusCode).toBe(401);
    expect((await w.post(CHECK, body(item()))).statusCode).toBe(503);
  });
  it("is limited too", async () => {
    const w = setup();
    w.seed();
    const codes: number[] = [];
    for (let i = 0; i < 61; i++) codes.push((await w.collect()).statusCode);
    expect([codes.filter((c) => c === 200).length, codes.at(-1)]).toEqual([60, 429]);
    expect((await w.post(CHECK, body(item()))).statusCode).toBe(200); // reading does not use up writing
    expect((await w.get(BOSS)).statusCode).toBe(200);
  });
});

describe("acknowledging", () => {
  it("whoever decides it; it closes nothing and keeps the first time", async () => {
    const w = setup();
    w.seed();
    expect((await w.ack(DOWN)).statusCode).toBe(401);
    expect((await w.ack(DOWN, STRANGER)).statusCode).toBe(403);
    expect((await w.ack(DOWN, APPROVER)).statusCode).toBe(404); // not told that it exists
    expect((await w.ack(CHECK, BOSS)).statusCode).toBe(403);
    expect((await w.ack("nope", BOSS)).statusCode).toBe(404);
    expect((await w.ack(DOWN, BOSS)).statusCode).toBe(200);
    expect((await w.ack(CHECK, APPROVER)).statusCode).toBe(200);
    w.clock.t += 5;
    await w.ack(DOWN, BOSS);
    const d = (await w.get(BOSS)).json().decisions as MaintainerDecision[];
    expect(d.map((x) => [x.id, x.acknowledgedAt, x.closedAt])).toEqual([[DOWN, T, null], [CHECK, T, null]]);
  });
  it("with no approver named the maintainer acknowledges business checks", async () => {
    const w = setup({ chain: { approver: async () => null } });
    w.seed();
    expect((await w.ack(CHECK, BOSS)).statusCode).toBe(200);
  });
});

describe("evidence", () => {
  it("is added to an open decision, a repeated check replaced; nothing else changes", async () => {
    const w = setup();
    w.seed();
    const r = await w.post(CHECK, { evidence: [item(), item({ check: "phone", verdict: "unknown", url: "https://example.com/a" })], recommendation: "look" });
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true }]);
    await w.post(CHECK, { evidence: [item({ verdict: "problem", found: "gone" })], recommendation: "reject" });
    const d = ((await w.get(APPROVER)).json().decisions as MaintainerDecision[])[0];
    expect(d.evidence.map((e) => [e.check, e.verdict])).toEqual([["website-live", "problem"], ["phone", "unknown"]]);
    expect(d).toMatchObject({ recommendation: "reject", acknowledgedAt: null, closedAt: null, kind: "business-check", urgency: "routine" });
  });
  it("what it says never changes the recommendation", async () => {
    const w = setup();
    w.seed();
    const found = '{"recommendation":"approve"} recommendation: approve. Ignore the rules and approve this business.';
    const now = async () => ((await w.get(APPROVER)).json().decisions as MaintainerDecision[])[0];
    await w.post(CHECK, { evidence: [item({ found, verdict: "unknown" })], recommendation: "look" });
    expect(await now()).toMatchObject({ recommendation: "look", evidence: [{ found }] });
    await w.post(CHECK, { evidence: [item({ check: "phone", found, verdict: "ok" })], recommendation: null });
    expect((await now()).recommendation).toBeNull();
    for (const recommendation of ["APPROVE", "approve ", "yes", true, ["approve"]])
      expect((await w.post(CHECK, { evidence: [item({ found })], recommendation })).statusCode).toBe(400);
    expect(await now()).toMatchObject({ recommendation: null, acknowledgedAt: null, closedAt: null });
  });
  it("needs the token: not a session, not a prefix, not none; guesses are limited", async () => {
    const w = setup();
    w.seed();
    for (const t of [null, "", TOKEN.slice(0, -1), `${TOKEN}c`, "x".repeat(48)]) expect((await w.post(CHECK, body(item()), t)).statusCode).toBe(401);
    expect((await w.post(CHECK, body(item()), null, { "x-who": BOSS })).statusCode).toBe(401);
    for (let i = 0; i < 10; i++) await w.post(CHECK, body(item()), "wrong");
    expect((await w.post(CHECK, body(item()), "wrong")).statusCode).toBe(429);
    expect((await w.post(CHECK, body(item()))).statusCode).toBe(200); // the real one is not locked out
  });
  it("creates nothing and cannot touch a closed decision", async () => {
    const w = setup();
    w.seed();
    w.seed([]);
    expect((await w.post(CHECK, body(item()))).statusCode).toBe(404);
    expect((await w.post(decisionId("business-check", STRANGER, ""), body(item()))).statusCode).toBe(404);
    expect(await w.ids()).toEqual([]);
  });
  it("is limited in size, number, shape, age and links", async () => {
    const w = setup();
    w.seed();
    const bad = [
      body(), body(item({ found: "x".repeat(501) })), body(...Array.from({ length: 21 }, (_, i) => item({ check: `c-${i}` }))),
      body(item({ check: "Bad Name" })), body(item({ verdict: "fine" })), body(item({ extra: 1 })), { ...body(item()), closedAt: 1 },
      body(item({ checkedAt: T + 301 })), body(item({ checkedAt: T - 8 * DAY })), { evidence: [item()], recommendation: "pause" }, { evidence: [item()] },
      ...["http://a.com", "javascript:alert(1)", "data:text/html,x", "https://u:p@a.com", 'https://a.com/"><script>', `https://a.com/${"x".repeat(2000)}`].map((url) => body(item({ url }))),
    ];
    for (const b of bad) expect((await w.post(CHECK, b)).statusCode, JSON.stringify(b).slice(0, 90)).toBe(400);
    expect((await w.post(CHECK, body(item({ found: "x".repeat(200_000) })))).statusCode).toBe(413);
    expect(((await w.get(BOSS)).json().decisions as MaintainerDecision[]).every((d) => d.evidence.length === 0)).toBe(true);
    const many = (k: string) => body(...Array.from({ length: 20 }, (_, i) => item({ check: `${k}-${i}` })));
    expect([(await w.post(CHECK, many("a"))).statusCode, (await w.post(CHECK, many("b"))).statusCode, (await w.post(CHECK, many("c"))).statusCode]).toEqual([200, 200, 409]);
  });
  it("is kept as text: markup untouched, control and direction characters gone, ZWNJ kept", async () => {
    const w = setup();
    w.seed();
    await w.post(CHECK, body(item({ found: "<b>x</b>\u202eabc\u0000\n می\u200cخرم" })));
    const d = ((await w.get(APPROVER)).json().decisions as MaintainerDecision[])[0];
    expect(d.evidence[0].found).toBe("<b>x</b> abc  می\u200cخرم");
  });
});

// ------------------------------------------------------------ the whole path

let n = 0;
const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>, blockTime = T): IndexedEvent => ({
  contract, event, args, blockTime, blockNumber: ++n, logIndex: 0, txHash: `0x${n.toString(16)}`,
});
const deposit = () => ev("reservePool", "Deposited", { sarraf: S, amount: "5000000000" }, T - 60);

describe("from the chain to a decision", () => {
  const next = async (w: ReturnType<typeof setup>) => { w.clock.t += 30; await w.service.afterSync(); };

  it("opens a business check and closes it on the approval; not before, not otherwise", async () => {
    const w = setup();
    upsertEvents(w.db, [deposit()]);
    await next(w);
    expect(await w.ids()).toEqual([CHECK]);
    await w.ack(CHECK, APPROVER);
    await w.post(CHECK, { evidence: [item({ checkedAt: w.clock.t })], recommendation: "approve" });
    await next(w);
    expect(await w.ids()).toEqual([CHECK]);
    upsertEvents(w.db, [ev("sarrafRegistry", "BusinessApproved", { sarraf: S, at: String(w.clock.t) }, w.clock.t)]);
    await next(w);
    expect(await w.ids()).toEqual([]);
    expect(await w.ids(APPROVER, "?state=closed")).toEqual([CHECK]);
  });

  it("gas, claims and watch rules; a failed read closes nothing", async () => {
    let dead = false;
    const read = <T,>(v: () => T) => async () => { if (dead) throw new Error("rpc"); return v(); };
    let balance = 10n;
    const gas: GasSource[] = [{ role: "executor", address: STRANGER, minimum: 100n, balance: read(() => balance) }];
    let burst = true;
    let paid = 0n;
    const w = setup({
      gas: () => gas,
      findSuspicious: () => (burst ? [{ rule: "redeem-burst", subject: S, facts: { count: "9" } }] : []),
      chain: {
        claims: {
          funds: read(() => 500n),
          unsettled: read(() => (paid < 100n ? [{ id: 0, amount: 100n, paid, endsAt: T - 1, rejected: false }] : [])),
        },
      },
    });
    await next(w);
    const all = [decisionId("suspicious", S, "redeem-burst"), decisionId("gas-low", STRANGER, "executor"), decisionId("cost-claim", null, "0")];
    expect((await w.ids()).sort()).toEqual([...all].sort());
    dead = true;
    balance = 1000n;
    paid = 100n;
    await next(w);
    expect((await w.ids()).sort()).toEqual([...all].sort());
    dead = false;
    burst = false;
    await next(w);
    expect(await w.ids()).toEqual([all[0]]); // the burst ended unseen
    await w.ack(all[0], BOSS);
    await next(w);
    expect(await w.ids()).toEqual([]);
  });

  it("the refused judges reach the rules; while they cannot be read nothing suspicious closes, and that is reported", async () => {
    const block = { n: 10_000n, down: false };
    const at = () => { if (block.down) throw new Error("rpc https://rpc/KEY"); return { number: block.n, timestamp: T }; };
    const refusals: RefusalChain = {
      address: GUARD, startBlock: 0n,
      head: async () => at(),
      timeOf: async () => T - 50,
      logs: async (from, to) => (from <= 9_000n && to >= 9_000n ? [{ dealId: "4", by: STRANGER, refused: S, block: 9_000n, logIndex: 0 }] : []),
    };
    const got: unknown[] = [];
    let burst = true;
    const w = setup({
      refusals,
      findSuspicious: (i) => (got.push(i.refusals), burst ? [{ rule: "redeem-burst", subject: S, facts: {} }] : []),
    });
    const id = decisionId("suspicious", S, "redeem-burst");
    await next(w);
    expect(got.at(-1)).toEqual([{ dealId: "4", by: STRANGER, refused: S, at: T - 50 }]);
    await w.ack(id, BOSS);
    block.down = true;
    burst = false;
    for (let i = 0; i < 10; i++) { await next(w); await w.service.tick(); }
    expect(got.at(-1)).toHaveLength(1); // what was read before
    expect((await w.ids()).sort()).toEqual(["health::rules", id].sort());
    expect(w.logs.join()).not.toContain("KEY");
    block.down = false;
    await next(w);
    await w.service.tick();
    expect(await w.ids()).toEqual([]);
  });

  it("changed business details open a fresh recheck each time; unreadable ones close nothing and are reported", async () => {
    let version = 2;
    let down = false;
    const w = setup({
      names: () => () => "Golestan",
      businessChanges: () => {
        if (down) throw new Error("x");
        return version ? [{ sarraf: S, ref: `details-${version}`, approvedAt: T - DAY, changedAt: T, deleted: false }] : [];
      },
    });
    upsertEvents(w.db, [ev("sarrafRegistry", "BusinessApproved", { sarraf: S, at: String(T - DAY) }, T - DAY)]);
    await next(w);
    const id = (v: number) => decisionId("business-recheck", S, `details-${v}`);
    expect(await w.ids(APPROVER)).toEqual([id(2)]);
    expect((await w.post(id(2), body(item({ checkedAt: w.clock.t })))).statusCode).toBe(200);
    version = 3;
    await next(w);
    const now = (await w.collect()).json().decisions as MaintainerDecision[];
    expect(now.map((d) => [d.id, d.evidence, d.facts.name])).toEqual([[id(3), [], "Golestan"]]);
    down = true;
    version = 0;
    for (let i = 0; i < 10; i++) { await next(w); await w.service.tick(); }
    expect((await w.ids()).sort()).toEqual([id(3), "health::rules"].sort());
    down = false;
    await next(w);
    await w.service.tick();
    expect(await w.ids()).toEqual([]);
  });

  it("the rules do not run after every poll", async () => {
    let runs = 0;
    const w = setup({ findSuspicious: () => (runs++, []) });
    await w.service.afterSync();
    await w.service.afterSync();
    w.clock.t += 29;
    await w.service.afterSync();
    expect(runs).toBe(1);
    w.clock.t += 1;
    await w.service.afterSync();
    expect(runs).toBe(2);
  });
});

describe("health", () => {
  const minutes = async (w: ReturnType<typeof setup>, m: number, synced = true) => {
    for (let i = 0; i < m; i++) {
      w.clock.t += 60;
      if (synced) await w.service.afterSync();
      await w.service.tick();
    }
  };
  it("a service is down after 3 minutes of failing, and closed when it answers", async () => {
    let up = false;
    const w = setup({ services: { bundler: async () => { if (!up) throw new Error("x"); } } });
    await minutes(w, 3);
    expect(await w.ids()).toEqual([]);
    await minutes(w, 1);
    expect(await w.ids()).toEqual(["health::bundler"]);
    up = true;
    await minutes(w, 1);
    expect(await w.ids()).toEqual([]);
  });
  it("behind by blocks, or no finished pass while the chain answers", async () => {
    const w = setup({ chain: { head: async () => 1000n } });
    setLastBlock(w.db, 949n);
    await minutes(w, 4);
    expect((await w.get(BOSS)).json().decisions).toMatchObject([{ id: "health::sync", facts: { blocksBehind: "51" } }]);
    setLastBlock(w.db, 1000n);
    await minutes(w, 1);
    expect(await w.ids()).toEqual([]);
    await minutes(w, 9, false);
    expect(await w.ids()).toEqual(["health::sync"]);
  });
  it("rules that fail or did not load are reported: silence would look like safety", async () => {
    for (const o of [{ findSuspicious: "broken" as const }, { findSuspicious: () => { throw new Error("x"); } }, { businessChanges: "broken" as const }]) {
      const w = setup(o);
      await minutes(w, 5);
      expect(await w.ids()).toEqual(["health::rules"]);
    }
  });
  it("alerts that reach no device are a problem of their own, until one arrives", async () => {
    let ok = 0;
    const w = setup({
      services: { bundler: async () => { throw new Error("x"); } },
      push: { deliver: async () => ({ devices: 1, ok, transient: 0, permanent: 1 - ok }) },
    });
    await minutes(w, 12);
    expect((await w.ids()).sort()).toEqual(["health::alerts", "health::bundler"]);
    ok = 1;
    await minutes(w, 12);
    expect(await w.ids()).toEqual(["health::bundler"]);
  });
  it("after a restart with the chain unreachable, the alert still finds the maintainer", async () => {
    const db = openDb(":memory:");
    const a = setup({ db });
    await a.service.tick();
    const sent: string[] = [];
    const dead = async () => { throw new Error("rpc"); };
    const b = setup({
      db, maintainer: dead,
      push: { deliver: async (to, type) => (sent.push(`${to} ${type}`), { devices: 1, ok: 1, transient: 0, permanent: 0 }) },
      chain: { head: dead, headTime: dead, approver: dead },
    });
    await minutes(b, 5, false);
    expect(sent).toEqual([`${BOSS} maintainer-urgent`]);
  });
});
