/**
 * Sealed payments, server side: the payer is never told an account, and every
 * payment the contract reports ends opened or sent back, restarts included.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { paymentCheckCode, sarrafSlug, sealKeyOf, sealOf } from "@dovizir/sdk";
import { openDb, type DB } from "../src/db.js";
import { claimHandle, createPayToken, initDirectorySchema, LOOKUP_LIMITS, NEWCOMER_LOOKUPS, registerContact, retireHandle } from "../src/directory.js";
import { registerDirectoryRoutes } from "../src/directory-routes.js";
import {
  createSeal, ENDED_KEEP_S, initSealedPaySchema, liveSeals, madeHere, OPEN_MARGIN_S, openerCheck, SealKeeper, SEALS_ASKED_PER_DAY, SEALS_PER_DAY, UNPAID_KEEP_S,
  type Answer, type Openers, type SealChain, type SealRow, type SealStep,
} from "../src/sealed-pay.js";

type Hex = `0x${string}`;
const CHAIN = 31337;
const SEALED = "0x5ea1ed0000000000000000000000000000005ea1" as Hex;
const ZERO = "0x0000000000000000000000000000000000000000";
const PEPPER = "test-pepper-never-in-git";
const NOW = 1_800_000_000;
const fresh = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Hex;

function setup() {
  const db = openDb(":memory:");
  initDirectorySchema(db);
  const p = { sarraf: fresh(), other: fresh(), payer: fresh(), payee: fresh(), shop: fresh(), newcomer: fresh() };
  const home = new Map<string, string>([[p.payer, p.sarraf], [p.payee, p.other], [p.shop, p.other]]);
  const clock = { t: NOW };
  const down = { chain: false };
  const opener = { named: "0xAB", ours: "0xab" };
  const app = Fastify();
  registerDirectoryRoutes(app, {
    db, chainId: CHAIN, guard: ZERO, chain: {} as never,
    now: () => clock.t,
    reader: (req) => (req.headers.authorization as string | undefined)?.slice(7).toLowerCase() ?? null,
    sarrafOf: async (a) => {
      if (down.chain) throw new Error(`rpc failed for ${a}`);
      return home.get(a.toLowerCase()) ?? ZERO;
    },
    isSarraf: (a) => [p.sarraf, p.other, ...home.values()].includes(a.toLowerCase() as Hex),
    isCertified: (a) => [p.sarraf, p.other].includes(a.toLowerCase() as Hex),
    everCertified: (a) => [p.sarraf, p.other].includes(a.toLowerCase() as Hex),
    maintainer: async () => null,
    sarrafs: () => [p.sarraf, p.other],
    sarrafName: () => "Golestan",
    pepper: PEPPER,
    sealed: {
      contract: SEALED,
      ready: openerCheck(async () => {
        if (down.chain) throw new Error("rpc failed");
        return opener;
      }, { ms: () => clock.t * 1000 }),
    },
    shopInfo: async (a) => ({ open: a === p.shop, shipDays: 5 }),
  });
  claimHandle(db, p.payee, "sara-k", NOW);
  claimHandle(db, p.shop, "bahar-shop", NOW);
  registerContact(db, PEPPER, "sara@example.com", p.payee);
  registerContact(db, PEPPER, "+989121234567", p.payee);
  const post = (url: string, who: string | null, payload: unknown) =>
    app.inject({ method: "POST", url, headers: who ? { authorization: `Bearer ${who}` } : {}, payload: payload as object });
  const tranche = BigInt(p.sarraf).toString();
  const seal = async (who: string, q: string, o: Record<string, unknown> = {}) => {
    const r = (await post("/directory/resolve", who, { q })).json();
    return post("/pay/seal", who, { q, ref: r.ref ?? "0".repeat(32), id: tranche, amount: "5000000", ...o });
  };
  return { app, db, p, home, clock, down, opener, post, seal, tranche };
}

/** Everything a client can see of a response. */
const wire = (r: { body: string; headers: unknown }) => `${r.body}${JSON.stringify(r.headers)}`.toLowerCase();

describe("nobody is told an address before paying", () => {
  it("no answer on the way to a payment contains it: hits, misses, refusals, errors", async () => {
    const s = setup();
    const { token } = createPayToken(s.db, s.p.payee, NOW);
    const seen: string[] = [];
    const keep = async (r: Promise<{ body: string; headers: unknown; statusCode: number }>) => {
      const x = await r;
      seen.push(wire(x));
      return x;
    };
    for (const q of ["@sara-k", "sara-k", "sara@example.com", "+989121234567", token]) {
      const r = await keep(s.post("/directory/resolve", s.p.payer, { q }));
      expect(r.statusCode, q).toBe(200);
      expect((await keep(s.seal(s.p.payer, q))).statusCode, q).toBe(201);
    }
    await keep(s.seal(s.p.payer, "@sara-k", { amount: "1" }));
    await keep(s.seal(s.p.payer, "@sara-k", { ref: "f".repeat(32) }));
    await keep(s.seal(s.p.payer, "@sara-k", { id: "x" }));
    await keep(s.post("/shop/target", s.p.payer, { q: "@sara-k" })); // not a shop
    await keep(s.post("/directory/resolve", s.p.newcomer, { q: "@sara-k" }));
    await keep(s.post("/directory/resolve", null, { q: "@sara-k" }));
    s.down.chain = true;
    await keep(s.post("/directory/resolve", s.p.payer, { q: "@sara-k" }));
    for (const body of seen) {
      expect(body).not.toContain(s.p.payee.slice(2));
      expect(body).not.toMatch(/0x[0-9a-f]{40}\b/);
      // nor the public function of the address, which would find it on chain
      expect(body).not.toContain(paymentCheckCode(CHAIN, s.p.payee));
    }
  });

  it("the account is given only where it is already known", async () => {
    const s = setup();
    const account = async (who: string, q: string) => (await s.post("/directory/resolve", who, { q })).json().account;
    expect(await account(s.p.payer, "@sara-k")).toBeUndefined();
    expect(await account(s.p.sarraf, "@sara-k")).toBeUndefined(); // another sarraf's customer
    expect(await account(s.p.other, "@sara-k")).toBe(s.p.payee); // its own
    expect(await account(s.p.payer, sarrafSlug(s.p.other))).toBe(s.p.other); // a sarraf's is public
    const { token } = createPayToken(s.db, s.p.newcomer, NOW);
    expect(await account(s.p.sarraf, token)).toBe(s.p.newcomer); // asking to be added
    expect(await account(s.p.payer, token)).toBeUndefined();
  });

  it("a ref is the payer's own, stable through a new handle, and different for another account", async () => {
    const s = setup();
    const ref = async (who: string, q: string) => (await s.post("/directory/resolve", who, { q })).json().ref;
    const mine = await ref(s.p.payer, "@sara-k");
    expect(await ref(s.p.payer, "sara@example.com")).toBe(mine);
    expect(await ref(s.p.shop, "@sara-k")).not.toBe(mine);
    retireHandle(s.db, s.p.payee, "sara-k", s.p.payee, NOW);
    claimHandle(s.db, s.p.payee, "sara-two", NOW);
    expect(await ref(s.p.payer, "@sara-two")).toBe(mine);
    expect(await ref(s.p.payer, "@bahar-shop")).not.toBe(mine);
  });

  it("the payer is shown the same check code the payee's own screen shows", async () => {
    const s = setup();
    const shown = (await s.post("/directory/resolve", s.p.payer, { q: "@sara-k" })).json().code;
    const own = (await s.app.inject({ url: "/directory/me", headers: { authorization: `Bearer ${s.p.payee}` } })).json().code;
    expect(shown).toMatch(/^\d{6}$/);
    expect(own).toBe(shown);
    expect((await s.post("/directory/resolve", s.p.payer, { q: sarrafSlug(s.p.sarraf) })).json().code).toBeNull();
  });

  it("an open shop's account goes only to somebody ordering from it", async () => {
    const s = setup();
    expect((await s.post("/directory/resolve", s.p.payer, { q: "@bahar-shop" })).json()).not.toHaveProperty("account");
    expect((await s.post("/shop/target", s.p.payer, { q: "@bahar-shop" })).json()).toEqual({ open: true, self: false, shipDays: 5, account: s.p.shop });
    expect((await s.post("/shop/target", s.p.payer, { q: "@sara-k" })).json()).toEqual({ open: false, self: false });
    expect((await s.post("/shop/target", s.p.newcomer, { q: "@bahar-shop" })).statusCode).toBe(403);
  });
});

describe("POST /pay/seal", () => {
  it("answers the hash the contract will compute, and nothing else", async () => {
    const s = setup();
    const r = await s.seal(s.p.payer, "@sara-k");
    expect(Object.keys(r.json()).sort()).toEqual(["payBy", "seal"]);
    const [row] = liveSeals(s.db);
    const pay = { payer: s.p.payer, id: BigInt(s.tranche), amount: 5_000_000n };
    expect(row).toMatchObject({ ...pay, recipient: s.p.payee, seal: r.json().seal });
    expect(sealOf(CHAIN, SEALED, { ...pay, to: s.p.payee, salt: row!.salt })).toBe(r.json().seal);
    expect(row!.key).toBe(sealKeyOf(pay, r.json().seal));
    expect(row!.salt).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("two seals of the same payment differ", async () => {
    const s = setup();
    expect((await s.seal(s.p.payer, "@sara-k")).json().seal).not.toBe((await s.seal(s.p.payer, "@sara-k")).json().seal);
  });

  it("refuses when the name now points to somebody else, for yourself, and for dust", async () => {
    const s = setup();
    const { ref } = (await s.post("/directory/resolve", s.p.payer, { q: "sara@example.com" })).json();
    registerContact(s.db, PEPPER, "sara@example.com", s.p.shop);
    const body = { q: "sara@example.com", ref, id: s.tranche, amount: "5000000" };
    expect((await s.post("/pay/seal", s.p.payer, body)).statusCode).toBe(409);
    claimHandle(s.db, s.p.payer, "me-myself", NOW);
    expect((await s.seal(s.p.payer, "@me-myself")).statusCode).toBe(400);
    expect((await s.seal(s.p.payer, "@bahar-shop", { amount: "99999" })).statusCode).toBe(400);
    expect((await s.seal(s.p.payer, "@bahar-shop", { id: (2n ** 256n).toString() })).statusCode).toBe(400);
    expect(liveSeals(s.db)).toHaveLength(0);
  });

  /** Asks for one more seal, five seconds later; `paid`: and pays it; otherwise the prompt is closed, and the seal dropped in time. */
  const asking = async (s: ReturnType<typeof setup>) => {
    const { ref } = (await s.post("/directory/resolve", s.p.payer, { q: "@sara-k" })).json();
    return async (paid: boolean) => {
      s.clock.t += 5;
      const r = await s.post("/pay/seal", s.p.payer, { q: "@sara-k", ref, id: s.tranche, amount: "5000000" });
      if (r.statusCode === 201) // as the keeper does
        s.db.prepare(`UPDATE sealed_payments SET ${paid ? "paid = 1" : "outcome = 'expired'"} WHERE seal = ?`).run(r.json().seal);
      return r.statusCode;
    };
  };

  it("counts payments towards the payer's daily share, not prompts that were closed", async () => {
    const s = setup();
    const ask = await asking(s);
    for (let i = 0; i < SEALS_PER_DAY; i++) {
      expect(await ask(false)).toBe(201);
      expect(await ask(true)).toBe(201);
    }
    expect(await ask(true)).toBe(429);
    s.clock.t += 86_400;
    expect(await ask(true)).toBe(201);
  });

  it("seals that can still be paid count as payments", async () => {
    const s = setup();
    const { ref } = (await s.post("/directory/resolve", s.p.payer, { q: "@sara-k" })).json();
    const ask = async () => (s.clock.t += 5, (await s.post("/pay/seal", s.p.payer, { q: "@sara-k", ref, id: s.tranche, amount: "5000000" })).statusCode);
    for (let i = 0; i < SEALS_PER_DAY; i++) expect(await ask()).toBe(201);
    expect(await ask()).toBe(429);
    // The server drops them; nothing was paid.
    const keeper = new SealKeeper({ db: s.db, chain: Object.assign(new FakeChain(), { time: s.clock.t + UNPAID_KEEP_S + 1 }), now: () => s.clock.t + UNPAID_KEEP_S + 1 });
    await keeper.tick();
    expect(await ask()).toBe(201);
  });

  it("asking has a limit of its own, and spends the lookup budget", async () => {
    const s = setup();
    const ask = await asking(s);
    for (let i = 0; i < SEALS_ASKED_PER_DAY; i++) expect(await ask(false)).toBe(201);
    expect(await ask(false)).toBe(429);
    s.clock.t += 86_400;
    expect(await ask(false)).toBe(201);
    let last = 0;
    for (let i = 0; i <= LOOKUP_LIMITS.account.minute; i++) last = (await s.seal(s.p.shop, "@sara-k")).statusCode;
    expect(last).toBe(429);
  });

  it("a payer whose sarraf was never certified has its small lookup limits here and at a shop too", async () => {
    const s = setup();
    const desk = fresh(); // has members, never certified
    const ask = async (who: string, i: number) =>
      (i % 3 === 0 ? await s.post("/directory/resolve", who, { q: "@sara-k" })
        : i % 3 === 1 ? await s.post("/shop/target", who, { q: "@bahar-shop" })
        : await s.post("/pay/seal", who, { q: "@sara-k", ref: "0".repeat(32), id: s.tranche, amount: "5000000" })).statusCode;
    const payer = fresh();
    s.home.set(payer, desk);
    for (let i = 0; i < NEWCOMER_LOOKUPS.member.minute; i++) expect(await ask(payer, i)).toBe([200, 200, 409][i % 3]);
    for (let i = 0; i < 3; i++) expect(await ask(payer, i)).toBe(429);
    // The sarraf's members together have a limit as well.
    let served = NEWCOMER_LOOKUPS.member.minute;
    for (let m = 0; m < 4; m++) {
      const member = fresh();
      s.home.set(member, desk);
      for (let i = 0; i < NEWCOMER_LOOKUPS.member.minute; i++) if ((await ask(member, i)) !== 429) served++;
    }
    expect(served).toBe(NEWCOMER_LOOKUPS.sarraf.minute);
    // A certified sarraf's customer is not in it, and none of the answers names the account.
    const ok = await s.post("/directory/resolve", s.p.payer, { q: "@sara-k" });
    expect(ok.statusCode).toBe(200);
    expect(wire(ok)).not.toContain(s.p.payee);
  });

  it("hands out nothing while the contract names another opener than this server, or none", async () => {
    const s = setup();
    s.opener.named = ZERO;
    expect((await s.seal(s.p.payer, "@sara-k")).statusCode).toBe(503);
    s.clock.t += 60;
    s.opener.named = s.opener.ours;
    expect((await s.seal(s.p.payer, "@sara-k")).statusCode).toBe(201);
    s.opener.named = "0xcd"; // replaced: noticed within a minute
    s.clock.t += 60;
    expect((await s.seal(s.p.payer, "@sara-k")).statusCode).toBe(503);
    expect(liveSeals(s.db)).toHaveLength(1);
  });
});

describe("whether this server is the contract's opener", () => {
  function check() {
    const t = { ms: 0, reads: 0, logs: [] as string[], now: { named: "0xAB", ours: "0xab" } as Openers | null };
    const ready = openerCheck(async () => {
      t.reads++;
      if (!t.now) throw new Error("rpc down at https://secret.example");
      return t.now;
    }, { ms: () => t.ms, log: (m) => t.logs.push(m) });
    return { t, ready };
  }

  it("not before the chain has answered; later its last answer stands while it does not", async () => {
    const { t, ready } = check();
    const same = t.now;
    t.now = null;
    expect(await ready()).toBe(false);
    t.now = same;
    t.ms += 2_000;
    expect(await ready()).toBe(true);
    t.now = null;
    t.ms += 60_000;
    expect(await ready()).toBe(true);
    t.now = { named: "0xcd", ours: "0xab" };
    t.ms += 2_000;
    expect(await ready()).toBe(false);
    t.now = null;
    t.ms += 60_000;
    expect(await ready()).toBe(false);
    expect(t.logs).toHaveLength(3);
    expect(t.logs[2]).toContain("0xcd");
    for (const l of t.logs) expect(l).not.toContain("secret");
  });

  it("asks the chain at most once a minute", async () => {
    const { t, ready } = check();
    for (let i = 0; i < 59; i++) {
      await ready();
      t.ms += 1_000;
    }
    expect(t.reads).toBe(1);
    t.ms += 1_000;
    await ready();
    expect(t.reads).toBe(2);
  });
});

// ------------------------------------------------------------------ keeper

const ID = 77n;
class FakeChain implements SealChain {
  time = NOW;
  state = new Map<string, bigint>();
  answer: Answer = "yes";
  ok: Answer = "yes";
  failStates = false;
  failSend = false;
  /** false: the bundler takes it and it never lands. */
  lands = true;
  sent: { step: SealStep; seal: string; lane: number }[] = [];
  /** The time from which each step must not run. */
  before: (bigint | undefined)[] = [];
  async states(keys: Hex[]) {
    if (this.failStates) throw new Error("rpc down");
    return { states: keys.map((k) => this.state.get(k) ?? 0n), time: this.time, block: BigInt(this.time) };
  }
  accepts = async (_r: SealRow, block: bigint) => this.at(block, this.answer);
  works = async (_s: SealStep, _r: SealRow, block: bigint) => this.at(block, this.ok);
  private at(block: bigint, a: Answer) {
    expect(block).toBe(BigInt(this.time)); // the block the payment was seen in
    return a;
  }
  async send(step: SealStep, r: SealRow, lane: number, before?: bigint) {
    this.before.push(before);
    if (this.failSend) throw new Error("bundler down");
    this.sent.push({ step, seal: r.seal, lane });
    if (this.lands) this.state.set(r.key, step === "open" ? 1n : 2n);
  }
  pay(r: SealRow) { this.state.set(r.key, BigInt(this.time + 600)); }
}

function keeper(db: DB = openDb(":memory:")) {
  initSealedPaySchema(db);
  const chain = new FakeChain();
  const logs: string[] = [];
  const make = () => new SealKeeper({ db, chain, now: () => chain.time, ms: () => chain.time * 1000, log: (m) => logs.push(m) });
  const k = { current: make() };
  const payer = fresh(), recipient = fresh();
  const add = (amount = 5_000_000n) => {
    const seal = createSeal(db, { chainId: CHAIN, contract: SEALED }, { payer, recipient, id: ID, amount }, chain.time)!;
    return liveSeals(db).find((r) => r.seal === seal)!;
  };
  const run = async (seconds = 1) => {
    for (let i = 0; i < seconds; i++) { chain.time += 1; await k.current.tick(); }
  };
  const outcome = (r: SealRow) => db.prepare("SELECT outcome, recipient, salt FROM sealed_payments WHERE seal = ?").get(r.seal) as Record<string, unknown>;
  return { db, chain, logs, restart: () => (k.current = make()), add, run, outcome, recipient };
}

describe("the keeper", () => {
  it("an opening must end before the money goes back; a return has no such limit", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    const back = t.chain.state.get(r.key);
    await t.run(1);
    expect(t.chain.before).toEqual([back]);
    const other = t.add();
    t.chain.answer = "no";
    t.chain.pay(other);
    await t.run(1);
    expect(t.chain.sent.at(-1)!.step).toBe("refund");
    expect(t.chain.before.at(-1)).toBeUndefined();
  });
  it("does nothing before the money is there, opens within a second after, then forgets who it was for", async () => {
    const t = keeper();
    const r = t.add();
    await t.run(5);
    expect(t.chain.sent).toEqual([]);
    t.chain.pay(r);
    await t.run(1);
    expect(t.chain.sent).toEqual([{ step: "open", seal: r.seal, lane: 0 }]);
    await t.run(1);
    expect(t.outcome(r)).toEqual({ outcome: "delivered", recipient: null, salt: null });
    await t.run(60);
    expect(t.chain.sent).toHaveLength(1);
  });

  it("sends it back, without opening, when the account would refuse it", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    t.chain.answer = "no";
    await t.run(2);
    expect(t.chain.sent.map((x) => x.step)).toEqual(["refund"]);
    expect(t.outcome(r).outcome).toBe("returned");
  });

  it("does not guess while it cannot ask", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    t.chain.answer = "unknown";
    await t.run(30);
    expect(t.chain.sent).toEqual([]);
    t.chain.answer = "yes";
    await t.run(60);
    expect(t.chain.sent.map((x) => x.step)).toEqual(["open"]);
  });

  it("never opens near the deadline", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    t.chain.time += 600 - OPEN_MARGIN_S;
    await t.run(1);
    expect(t.chain.sent.map((x) => x.step)).toEqual(["refund"]);
  });

  it("a server that died between the two steps goes on where it stopped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dvz-seal-"));
    const first = keeper(openDb(join(dir, "a.db")));
    const r = first.add();
    first.chain.pay(r);
    first.db.close(); // gone before the first look
    const second = keeper(openDb(join(dir, "a.db")));
    second.chain.state = first.chain.state;
    second.chain.time = first.chain.time + 30;
    await second.run(2);
    expect(second.chain.sent.map((x) => x.step)).toEqual(["open"]);
    expect(second.outcome(r).outcome).toBe("delivered");
    second.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("back only after the deadline: the money goes back, never to the recipient", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    t.chain.time += 900;
    t.restart();
    await t.run(1);
    expect(t.chain.sent.map((x) => x.step)).toEqual(["refund"]);
  });

  it("does not send twice while one is on its way, and tries again if it never lands", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    t.chain.lands = false;
    await t.run(10);
    expect(t.chain.sent).toHaveLength(1);
    t.chain.lands = true;
    await t.run(20);
    expect(t.chain.sent).toHaveLength(2);
    expect(t.outcome(r).outcome).toBe("delivered");
  });

  it("outages of the chain, the bundler, or a pause only delay it; nothing is logged but a name", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.pay(r);
    t.chain.failStates = true;
    await t.run(3);
    t.chain.failStates = false;
    t.chain.failSend = true;
    await t.run(3);
    t.chain.failSend = false;
    t.chain.ok = "no"; // paused
    await t.run(30);
    expect(t.chain.sent).toEqual([]);
    t.chain.ok = "yes";
    await t.run(60);
    expect(t.outcome(r).outcome).toBe("delivered");
    expect(t.logs.length).toBeGreaterThan(0);
    for (const l of t.logs) expect(l).not.toMatch(/0x|down/);
  });

  it("carries at most four at a time", async () => {
    const t = keeper();
    const rows = Array.from({ length: 6 }, (_, i) => t.add(1_000_000n + BigInt(i)));
    t.chain.lands = false;
    rows.forEach((r) => t.chain.pay(r));
    await t.run(1);
    expect(t.chain.sent.map((x) => x.lane).sort()).toEqual([0, 1, 2, 3]);
    t.chain.lands = true;
    await t.run(40);
    expect(rows.every((r) => t.outcome(r).outcome === "delivered")).toBe(true);
  });

  it("keeps lanes for new payments while those tried before are on their way", async () => {
    const t = keeper();
    const old = Array.from({ length: 6 }, (_, i) => t.add(1_000_000n + BigInt(i)));
    old.forEach((r) => t.chain.pay(r));
    t.chain.ok = "no"; // paused
    await t.run(3);
    t.chain.ok = "yes";
    t.chain.lands = false;
    await t.run(6);
    expect(t.chain.sent.map((x) => x.lane).sort()).toEqual([0, 1]);
    const fresh = t.add(9_000_000n);
    t.chain.pay(fresh);
    await t.run(1);
    expect(t.chain.sent[2]).toMatchObject({ seal: fresh.seal, lane: 2 });
  });

  it("knows the seals it made, for as long as there are histories", async () => {
    const t = keeper();
    const [done, back] = [t.add(1n), t.add(2n)];
    t.chain.pay(done);
    await t.run(2);
    t.chain.pay(back);
    t.chain.answer = "no";
    await t.run(2);
    expect([t.outcome(done).outcome, t.outcome(back).outcome]).toEqual(["delivered", "returned"]);
    expect([done.seal, done.seal.toUpperCase().replace("0X", "0x"), back.seal].map(madeHere(t.db))).toEqual([true, true, true]);
    t.chain.time += ENDED_KEEP_S + 5;
    await t.run(1);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM sealed_payments").get()).toEqual({ n: 0 });
    expect(t.db.prepare("SELECT * FROM delivered_seals").all()).toEqual([{ seal: done.seal }]); // the hash, nothing else
    expect([done.seal, back.seal, `0x${"12".repeat(32)}`].map(madeHere(t.db))).toEqual([true, false, false]);
  });

  it("a seal is not dropped while the chain stands still", async () => {
    const t = keeper();
    const r = t.add();
    const frozen = t.chain.time;
    const k = new SealKeeper({ db: t.db, chain: t.chain, now: () => frozen + 3600 });
    await k.tick();
    expect(t.outcome(r).outcome).toBeNull();
  });

  it("an unpaid seal is dropped when it can no longer be paid, recipient and all", async () => {
    const t = keeper();
    const r = t.add();
    t.chain.time += UNPAID_KEEP_S - 1;
    await t.run(1);
    expect(t.outcome(r).outcome).toBeNull();
    await t.run(61);
    expect(t.outcome(r)).toEqual({ outcome: "expired", recipient: null, salt: null });
  });
});

describe("one person's payments and everybody else's", () => {
  /** Some payers' money cannot move for now; each look takes `look` seconds. */
  class BusyChain extends FakeChain {
    stuck = new Set<string>();
    /** payer → steps the bundler still takes today. */
    budget = new Map<string, number>();
    look = 0;
    override async states(keys: Hex[]) {
      this.time += this.look;
      return { states: keys.map((k) => this.state.get(k) ?? 0n), time: Math.floor(this.time), block: 1n };
    }
    override accepts = async (r: SealRow) => (this.stuck.has(r.payer) ? "no" as const : "yes" as const);
    override works = async (_s: SealStep, r: SealRow) => (this.stuck.has(r.payer) ? "no" as const : "yes" as const);
    override async send(step: SealStep, r: SealRow) {
      const left = this.budget.get(r.payer);
      if (left === 0) throw new Error("Sealed: day budget");
      if (left !== undefined) this.budget.set(r.payer, left - 1);
      this.state.set(r.key, step === "open" ? 1n : 2n);
    }
  }
  const who = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;

  function stage() {
    const db = openDb(":memory:");
    initSealedPaySchema(db);
    const chain = new BusyChain();
    const keeper = new SealKeeper({ db, chain, now: () => Math.floor(chain.time), ms: () => chain.time * 1000 });
    const pay = (payer: Hex) => {
      const seal = createSeal(db, { chainId: CHAIN, contract: SEALED }, { payer, recipient: who(9), id: ID, amount: 100_000n }, Math.floor(chain.time))!;
      const key = (db.prepare("SELECT pay_key AS k FROM sealed_payments WHERE seal = ?").get(seal) as { k: string }).k;
      chain.state.set(key, BigInt(Math.floor(chain.time) + 600));
      return key;
    };
    /** Seconds until somebody else's payment is delivered. */
    const another = async () => {
      chain.time += 1;
      const key = pay(who(0xbeef));
      const start = chain.time;
      while (chain.time < start + 600) {
        const before = chain.time;
        await keeper.tick();
        chain.time = Math.max(chain.time, before + 1);
        if (chain.state.get(key)! <= 2n) return { seconds: chain.time - start, delivered: chain.state.get(key) === 1n };
      }
      return { seconds: Infinity, delivered: false };
    };
    return { chain, keeper, pay, another };
  }

  for (const [waiting, look] of [[99, 0], [199, 0], [199, 1.5], [199, 2], [599, 0.7]] as const)
    it(`${waiting} payments that cannot move yet, a look of ${look} s: the next person's arrives within half a minute`, async () => {
      const t = stage();
      for (let i = 0; i < waiting; i++) {
        const payer = who(0xa000 + Math.floor(i / SEALS_PER_DAY));
        t.chain.stuck.add(payer);
        t.pay(payer);
      }
      t.chain.look = look;
      for (let round = 0; round < 3; round++) {
        const r = await t.another();
        expect(r.delivered).toBe(true);
        expect(r.seconds).toBeLessThanOrEqual(30);
      }
    }, 60_000);

  it("the same beside payments whose steps of the day are used up", async () => {
    const t = stage();
    for (let p = 0; p < 12; p++) {
      t.chain.budget.set(who(0xa000 + p), 5);
      for (let i = 0; i < SEALS_PER_DAY; i++) t.pay(who(0xa000 + p));
    }
    const r = await t.another();
    expect(r.delivered).toBe(true);
    expect(r.seconds).toBeLessThanOrEqual(30);
  }, 60_000);
});
