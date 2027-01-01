// Phone + email recovery: codes, limits, what the server keeps and what it
// refuses to say, and the dev sender's chain lock.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { buildRecoveryContactsTypedData, contactsDigest } from "@dovizir/sdk";
import { openDb, setLastBlock, upsertEvents } from "../src/db.js";
import { createCodeSender, type OutgoingMessage } from "../src/code-sender.js";
import {
  CODE_ATTEMPTS,
  MAX_OPEN_REQUESTS,
  NEWCOMER_SHARE,
  registerRecoveryRoutes,
  REQUEST_TTL_S,
  STARTED_TTL_S,
  type ModuleRequest,
} from "../src/recovery-routes.js";
import { verifierOf } from "../src/auth.js";

const GUARD = "0x3333333333333333333333333333333333333333" as const;
const MODULE = "0x4444444444444444444444444444444444444444";
// anvil's public dev keys
const member = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ME = member.address.toLowerCase();
const MAINT = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const SIGNER = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const PHONE = "+989121234567";
const EMAIL = "sara@example.com";
const X = `0x${"a1".repeat(32)}` as const;
const Y = `0x${"b2".repeat(32)}` as const;
const NONE: ModuleRequest = { x: "0x", y: "0x", readyAt: 0, started: false };

async function world(opts: { sender?: boolean; sendsPerDay?: number } = {}) {
  const db = openDb(":memory:");
  const app = Fastify();
  const sent: OutgoingMessage[] = [];
  const pushed: [string, string][] = [];
  const state = { t: 1_800_000_000, optedIn: true, eligible: true, request: NONE, done: false, doneKey: "" };
  /** account → its sarraf, for the members of a never-certified one. */
  const newSarrafs = new Map<string, string>();
  let session: string | null = null;
  const routes = registerRecoveryRoutes(app, {
    db,
    chainId: 31337,
    guard: GUARD,
    moduleAddress: MODULE,
    verifier: verifierOf(),
    reader: () => session,
    pepper: "p".repeat(32),
    sender: opts.sender === false ? null : { send: async (m) => void sent.push(m) },
    chain: {
      optedIn: async () => state.optedIn,
      signer: async () => SIGNER,
      dovizirRequest: async () => state.request,
      sarrafRequest: async () => NONE,
      isOwnerKey: async (_a, _x, y) => state.done || y === state.doneKey,
    },
    eligible: async () => state.eligible,
    newSarrafOf: (a) => newSarrafs.get(a) ?? null,
    sendsPerDay: opts.sendsPerDay,
    maintainer: async () => MAINT,
    sarrafOf: async () => "0x0000000000000000000000000000000000000000",
    notify: (a, type) => void pushed.push([a, type]),
    now: () => state.t,
  });
  const post = async (url: string, payload: object) => {
    const r = await app.inject({ method: "POST", url, payload });
    await new Promise((res) => setTimeout(res, 5)); // background sends
    return { status: r.statusCode, body: r.json() as any, text: r.body };
  };
  const signed = async (action: "set" | "remove", contacts: `0x${string}`, account = member) => {
    const issuedAt = state.t;
    const signature = await account.signTypedData(
      buildRecoveryContactsTypedData({ account: member.address, action, contacts, issuedAt: BigInt(issuedAt) }, 31337, GUARD) as never,
    );
    return { account: member.address, issuedAt, signature };
  };
  const codeFor = (channel: "sms" | "email") => [...sent].reverse().find((m) => m.channel === channel && m.code)!.code!;
  const setUp = async () => {
    const start = await post("/recovery/dovizir/contacts/start", { ...(await signed("set", contactsDigest(PHONE, EMAIL))), phone: PHONE, email: EMAIL });
    expect(start.status).toBe(200);
    const done = await post("/recovery/dovizir/contacts/confirm", {
      challenge: start.body.challenge, phone: PHONE, email: EMAIL, phoneCode: codeFor("sms"), emailCode: codeFor("email"),
    });
    expect(done.status).toBe(200);
  };
  /** Another account asks for its set-up codes, from its own phone. */
  const askAs = async (n: number, sarraf?: string) => {
    const who = privateKeyToAccount(`0x${(5000 + n).toString(16).padStart(64, "0")}`);
    if (sarraf) newSarrafs.set(who.address.toLowerCase(), sarraf);
    const phone = `+98912${1_000_000 + n}`;
    const email = `p${n}@example.com`;
    const issuedAt = state.t;
    const signature = await who.signTypedData(
      buildRecoveryContactsTypedData({ account: who.address, action: "set", contacts: contactsDigest(phone, email), issuedAt: BigInt(issuedAt) }, 31337, GUARD) as never,
    );
    const r = await app.inject({
      method: "POST",
      url: "/recovery/dovizir/contacts/start",
      remoteAddress: `10.0.${n >> 8}.${n & 255}`,
      payload: { account: who.address, issuedAt, signature, phone, email },
    });
    await new Promise((res) => setTimeout(res, 2)); // background sends
    return r.statusCode;
  };
  return { db, app, routes, sent, pushed, state, newSarrafs, post, signed, askAs, codeFor, setUp, as: (a: string | null) => (session = a) };
}

describe("setting up contacts", () => {
  it("needs the account's own signature over these very contacts, used once", async () => {
    const w = await world();
    const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    const body = { phone: PHONE, email: EMAIL };
    expect((await w.post("/recovery/dovizir/contacts/start", { ...(await w.signed("set", contactsDigest(PHONE, EMAIL), other)), ...body })).status).toBe(401);
    const good = await w.signed("set", contactsDigest(PHONE, EMAIL));
    expect((await w.post("/recovery/dovizir/contacts/start", { ...good, phone: "+15550000000", email: EMAIL })).status).toBe(401);
    expect((await w.post("/recovery/dovizir/contacts/start", { ...good, ...body })).status).toBe(200);
    expect((await w.post("/recovery/dovizir/contacts/start", { ...good, ...body })).status).toBe(401); // replay
  });

  it("never returns a code, keeps only keyed hashes, and tells the devices", async () => {
    const w = await world();
    const start = await w.post("/recovery/dovizir/contacts/start", { ...(await w.signed("set", contactsDigest(PHONE, EMAIL))), phone: PHONE, email: EMAIL });
    for (const m of w.sent) expect(start.text).not.toContain(m.code!);
    await w.post("/recovery/dovizir/contacts/confirm", { challenge: start.body.challenge, phone: PHONE, email: EMAIL, phoneCode: w.codeFor("sms"), emailCode: w.codeFor("email") });
    const dump = JSON.stringify(
      ["recovery_contacts", "recovery_challenges", "recovery_limits"].map((t) => w.db.prepare(`SELECT * FROM ${t}`).all()),
    );
    expect(dump).not.toContain("989121234567");
    expect(dump).not.toContain("sara@");
    expect(w.pushed).toContainEqual([ME, "recovery-contacts"]);
  });

  it("only members and sarrafs can make the server send, and only so often", async () => {
    const w = await world();
    w.state.eligible = false;
    const ask = async () =>
      (await w.post("/recovery/dovizir/contacts/start", { ...(await w.signed("set", contactsDigest(PHONE, EMAIL))), phone: PHONE, email: EMAIL })).status;
    expect(await ask()).toBe(403);
    expect(w.sent).toHaveLength(0);
    w.state.eligible = true;
    for (let i = 0; i < 3; i++) {
      w.state.t += 1;
      expect(await ask()).toBe(200);
    }
    w.state.t += 1;
    expect(await ask()).toBe(429);
  });
});

describe("recovering", () => {
  const request = (w: Awaited<ReturnType<typeof world>>, challenge: string, phoneCode: string, emailCode: string) =>
    w.post("/recovery/dovizir/request", { challenge, phone: PHONE, email: EMAIL, phoneCode, emailCode, x: X, y: Y });

  it("says the same for registered and unknown contacts, and sends nothing to strangers", async () => {
    const w = await world();
    await w.setUp();
    w.sent.length = 0;
    const unknown = await w.post("/recovery/dovizir/start", { phone: "+15551112222", email: "who@example.com" });
    expect(w.sent).toHaveLength(0);
    const known = await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL });
    expect(unknown.status).toBe(known.status);
    expect(Object.keys(unknown.body)).toEqual(Object.keys(known.body));
    expect(w.sent.map((m) => m.channel)).toEqual(["sms", "email"]);
    for (const m of w.sent) expect(known.text).not.toContain(m.code!);
  });

  it("sends nothing when the account has not opted in on chain", async () => {
    const w = await world();
    await w.setUp();
    w.sent.length = 0;
    w.state.optedIn = false;
    expect((await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).status).toBe(200);
    expect(w.sent).toHaveLength(0);
  });

  it("needs BOTH codes, and locks the challenge after too many tries", async () => {
    const w = await world();
    await w.setUp();
    const c = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
    const sms = w.codeFor("sms");
    const mail = w.codeFor("email");
    const not = (s: string) => (s === "000000" ? "000001" : "000000");
    expect((await request(w, c, sms, not(mail))).status).toBe(401);
    expect((await request(w, c, not(sms), mail)).status).toBe(401);
    for (let i = 2; i < CODE_ATTEMPTS; i++) expect((await request(w, c, not(sms), not(mail))).status).toBe(401);
    expect((await request(w, c, sms, mail)).status).toBe(401); // right codes, dead challenge
  });

  it("codes expire and work once", async () => {
    const w = await world();
    await w.setUp();
    const start = async () => (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge as string;
    const c = await start();
    w.state.t += 601;
    expect((await request(w, c, w.codeFor("sms"), w.codeFor("email"))).status).toBe(401);
    const d = await start();
    const codes = [w.codeFor("sms"), w.codeFor("email")] as const;
    expect((await request(w, d, ...codes)).status).toBe(200);
    expect((await request(w, d, ...codes)).status).toBe(401);
  });

  it("queues for a person, alerts devices and both contacts, and reports the chain's start", async () => {
    const w = await world();
    await w.setUp();
    const c = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
    w.sent.length = 0;
    w.state.t += 1;
    const c2 = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
    const r = await request(w, c2, w.codeFor("sms"), w.codeFor("email"));
    expect(c2).not.toBe(c);
    expect(r.body.ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(w.pushed).toContainEqual([ME, "recovery"]);
    expect(w.sent.filter((m) => m.kind === "recovery-requested").map((m) => m.channel)).toEqual(["sms", "email"]);

    const get = (url: string, headers: Record<string, string> = {}) => w.app.inject({ method: "GET", url, headers });
    w.as(ME);
    expect((await get("/recovery/dovizir/queue")).statusCode).toBe(403);
    for (const who of [MAINT, SIGNER]) {
      w.as(who);
      expect(((await get("/recovery/dovizir/queue")).json() as any).requests).toHaveLength(1);
    }
    const ticket = { "x-recovery-ticket": r.body.ticket };
    expect((await get("/recovery/dovizir/status", ticket)).json()).toMatchObject({ state: "review", account: ME });

    w.state.request = { x: X, y: Y, readyAt: w.state.t + 7 * 86400, started: false };
    w.sent.length = 0;
    await w.routes.tick();
    expect(w.sent.map((m) => m.kind)).toEqual(["recovery-started", "recovery-started"]);
    expect((await get("/recovery/dovizir/status", ticket)).json()).toMatchObject({ state: "started" });
  });

  it("done requests do not use up the queue's room", async () => {
    const w = await world();
    const add = w.db.prepare("INSERT INTO recovery_requests (id, ticket_hash, account, x, y, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 120; i++) add.run(`r${i}`, `t${i}`, ME, X, i < 60 ? "done" : Y, i);
    w.state.doneKey = "done";
    w.as(MAINT);
    const ids = ((await w.app.inject({ url: "/recovery/dovizir/queue" })).json() as any).requests.filter((r: any) => !r.done).map((r: any) => r.id);
    expect(ids.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, i) => `r${60 + i}`));
  });

  it("a start vetoed before the server looked still reads as cancelled", async () => {
    const w = await world();
    await w.setUp();
    const c = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
    const r = await request(w, c, w.codeFor("sms"), w.codeFor("email"));
    upsertEvents(w.db, [{ contract: "recoveryModule", event: "DovizirRecoveryInitiated", blockNumber: 1, blockTime: 1, logIndex: 0, txHash: "0x1", args: { account: ME, x: X, y: Y } }]);
    const status = await w.app.inject({ method: "GET", url: "/recovery/dovizir/status", headers: { "x-recovery-ticket": r.body.ticket } });
    expect(status.json()).toMatchObject({ state: "cancelled" });
    // The same phone asks again with the same key: the old start is not this request's.
    setLastBlock(w.db, 5n);
    w.state.t += 1;
    const c2 = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
    const again = await request(w, c2, w.codeFor("sms"), w.codeFor("email"));
    const next = await w.app.inject({ method: "GET", url: "/recovery/dovizir/status", headers: { "x-recovery-ticket": again.body.ticket } });
    expect(next.json()).toMatchObject({ state: "review" });
  });

  it("keeps a signed request past the review expiry until it is completed", async () => {
    const w = await world();
    await w.setUp();
    const file = async () => {
      w.state.t += 1;
      const c = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
      return (await request(w, c, w.codeFor("sms"), w.codeFor("email"))).body.ticket as string;
    };
    const stateOf = async (ticket: string) =>
      ((await w.app.inject({ method: "GET", url: "/recovery/dovizir/status", headers: { "x-recovery-ticket": ticket } })).json() as any).state;
    const signedOnChain = () => (w.state.request = { x: X, y: Y, readyAt: w.state.t + 7 * 86400, started: false });

    // Signed on day 8: the chain's 7 days end on day 15, past the 14-day expiry.
    const late = await file();
    w.state.t += 8 * 86400;
    signedOnChain();
    await w.routes.tick();
    w.state.t += 7 * 86400;
    await w.routes.tick();
    expect(await stateOf(late)).toBe("started");
    // Completed: now it goes like any other old request.
    w.state.done = true;
    await w.routes.tick();
    expect(await stateOf(late)).toBe("gone");

    // Never signed: 14 days, as before.
    w.state.done = false;
    w.state.request = NONE;
    const unsigned = await file();
    w.state.t += REQUEST_TTL_S;
    await w.routes.tick();
    expect(await stateOf(unsigned)).toBe("gone");

    // Signed and never completed: a hard stop.
    const stuck = await file();
    signedOnChain();
    await w.routes.tick();
    w.state.t += STARTED_TTL_S;
    await w.routes.tick();
    expect(await stateOf(stuck)).toBe("gone");
  });

  it("switching it off drops the contacts and any open request", async () => {
    const w = await world();
    await w.setUp();
    w.state.t += 1;
    expect((await w.post("/recovery/dovizir/contacts/remove", await w.signed("remove", `0x${"00".repeat(32)}`))).status).toBe(200);
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM recovery_contacts").get()).toEqual({ n: 0 });
  });

  it("is off (503) without a sender", async () => {
    const w = await world({ sender: false });
    expect((await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).status).toBe(503);
    expect((await w.app.inject({ method: "GET", url: "/recovery/dovizir/config" })).json()).toEqual({ available: false });
  });
});

describe("the limits of never-certified sarrafs", () => {
  it("their members' messages have a small budget, each sarraf and all together, and never spend the daily one", async () => {
    const w = await world({ sendsPerDay: 50 }); // 10 for new sarrafs together, 2 for each
    expect(await w.askAs(0, "0xs0")).toBe(200);
    expect(await w.askAs(1, "0xs0")).toBe(429); // told, not left waiting for a code
    for (let i = 1; i < 5; i++) expect(await w.askAs(10 + i, `0xs${i}`)).toBe(200);
    expect(await w.askAs(15, "0xs5")).toBe(429);
    expect(w.sent).toHaveLength(50 / NEWCOMER_SHARE.all);
    // Everybody else has the whole daily budget.
    for (let i = 0; i < 25; i++) expect(await w.askAs(100 + i), `${i}`).toBe(200);
    expect(await w.askAs(125)).toBe(429);
    expect(w.sent).toHaveLength(50 / NEWCOMER_SHARE.all + 50);
    w.state.t += 86_401;
    expect(await w.askAs(1, "0xs0")).toBe(200);
  });

  it("recovery codes and notices count there too", async () => {
    const w = await world({ sendsPerDay: 50 * NEWCOMER_SHARE.sarraf }); // 50 for each new sarraf
    w.newSarrafs.set(ME, "0xs0");
    await w.setUp();
    await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL });
    const spent = () =>
      w.db.prepare("SELECT bucket, COUNT(*) AS n FROM recovery_limits WHERE bucket LIKE 'sends%' GROUP BY bucket ORDER BY bucket").all();
    expect(spent()).toEqual([{ bucket: "sends:0xs0", n: 4 }, { bucket: "sends:new", n: 4 }]);
    // Once its sarraf is certified, from the daily one.
    w.newSarrafs.clear();
    w.state.t += 1;
    await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL });
    expect(spent()).toContainEqual({ bucket: "sends", n: 2 });
  });

  it("their open requests leave room for everybody else's", async () => {
    const w = await world();
    await w.setUp();
    const fill = (n: number, prefix: string, sarraf?: string) => {
      const add = w.db.prepare("INSERT INTO recovery_requests (id, ticket_hash, account, x, y, created_at) VALUES (?, 't', ?, ?, ?, ?)");
      for (let i = 0; i < n; i++) {
        add.run(`${prefix}${i}`, `0x${prefix}${i}`, X, Y, w.state.t);
        if (sarraf) w.newSarrafs.set(`0x${prefix}${i}`, sarraf);
      }
    };
    const file = async () => {
      w.state.t += 1;
      const c = (await w.post("/recovery/dovizir/start", { phone: PHONE, email: EMAIL })).body.challenge;
      return (await w.post("/recovery/dovizir/request", { challenge: c, phone: PHONE, email: EMAIL, phoneCode: w.codeFor("sms"), emailCode: w.codeFor("email"), x: X, y: Y })).status;
    };
    fill(MAX_OPEN_REQUESTS / NEWCOMER_SHARE.all, "new", "0xs0");
    expect(await file()).toBe(200);
    w.newSarrafs.set(ME, "0xs1");
    expect(await file()).toBe(429);
    w.newSarrafs.delete(ME);
    fill(MAX_OPEN_REQUESTS, "old");
    expect(await file()).toBe(429);
  });
});

describe("backup-key lookup", () => {
  it("returns the accounts that currently record the key", async () => {
    const w = await world();
    const key = "0x" + "77".repeat(20);
    const ev = (account: string, k: string, block: number) => ({
      contract: "recoveryModule" as const, event: "BackupKeySet", blockNumber: block, blockTime: 1, logIndex: 0,
      txHash: `0x${block}`, args: { account, kind: "1", key: k },
    });
    upsertEvents(w.db, [ev("0xaaa", key, 1), ev("0xbbb", key, 2), ev("0xbbb", "0x" + "00".repeat(20), 3)]);
    expect((await w.app.inject({ method: "GET", url: `/recovery/by-key/${key}` })).json()).toEqual({ accounts: [{ account: "0xaaa", kind: 1 }] });
  });
});

describe("the dev sender", () => {
  const env = () => ({ RECOVERY_CODE_SENDER: "dev", RECOVERY_DEV_OUTBOX: join(mkdtempSync(join(tmpdir(), "out-")), "o.jsonl") });
  it("is refused on Celo mainnet, whether the config or the RPC says so", async () => {
    await expect(createCodeSender(env(), 42220, async () => 42220)).rejects.toThrow(/refused on chain 42220/);
    await expect(createCodeSender(env(), 31337, async () => 42220)).rejects.toThrow(/refused on chain 42220/);
    await expect(createCodeSender(env(), 42220, async () => 31337)).rejects.toThrow(/refused on chain 42220/);
    await expect(createCodeSender(env(), 31337, async () => { throw new Error("down"); })).rejects.toThrow(/cannot read/);
  });
  it("any other chain or sender name is refused too; unset means off", async () => {
    await expect(createCodeSender(env(), 8453, async () => 8453)).rejects.toThrow(/refused/);
    await expect(createCodeSender({ RECOVERY_CODE_SENDER: "twilio" }, 31337, async () => 31337)).rejects.toThrow(/no such sender/);
    expect(await createCodeSender({}, 42220, async () => 42220)).toBeNull();
  });
  it("writes the outbox on a local chain", async () => {
    const e = env();
    const s = await createCodeSender(e, 31337, async () => 31337);
    await s!.send({ channel: "sms", to: PHONE, kind: "setup-code", code: "123456" });
    expect(readFileSync(e.RECOVERY_DEV_OUTBOX, "utf8")).toContain("123456");
  });
});
