// The desk's join queue: only the account can queue itself; only the sarraf can read its queue.
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildDeskAccessTypedData, buildJoinRequestTypedData } from "@dovizir/sdk";
import { openDb, setLastBlock, upsertEvents, type DB } from "../src/db.js";
import { initMembersSchema, JOIN_REQUEST_TTL_SECONDS, purgeJoinRequests, registerMembersRoutes } from "../src/members.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const NOW = 1_800_000_000;
const user = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const stranger = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

function app(db: DB = openDb(":memory:"), now = () => NOW) {
  initMembersSchema(db);
  const a = Fastify();
  registerMembersRoutes(a, { db, chainId: CHAIN, guard: GUARD, chain: { verifyTypedData: (x: any) => verifyTypedData(x) }, now });
  return a;
}
/** The MemberRegistry says `event` about the account in `block`, and the indexer has read it. */
function onChain(db: DB, block: number, event: string, args: Record<string, string>) {
  upsertEvents(db, [{ contract: "memberRegistry", event, blockNumber: block, blockTime: block, logIndex: 0, txHash: `0x${block}`, args: { member: user.address, ...args } }]);
  setLastBlock(db, BigInt(block));
}
const join = async (signer = user, name = "Sara") => {
  const request = { account: user.address, sarraf: sarraf.address, name, issuedAt: BigInt(NOW) };
  const signature = await signer.signTypedData(buildJoinRequestTypedData(request, CHAIN, GUARD) as never);
  return { request: { ...request, issuedAt: String(NOW) }, signature };
};
const access = async (signer = sarraf, issuedAt = NOW) => {
  const a = { sarraf: sarraf.address, purpose: "members-queue" as const, issuedAt: BigInt(issuedAt) };
  const signature = await signer.signTypedData(buildDeskAccessTypedData(a, CHAIN, GUARD) as never);
  return { access: { ...a, issuedAt: String(issuedAt) }, signature };
};

describe("join queue", () => {
  it("the account queues itself; the sarraf reads it; dismiss removes it", async () => {
    const a = app();
    const sent = await a.inject({ method: "POST", url: "/members/join", payload: await join() });
    expect(sent.statusCode).toBe(201);
    expect(sent.json()).toEqual({ ok: true }); // no server-made check code
    const q = await a.inject({ method: "POST", url: "/members/queue", payload: await access() });
    expect(q.statusCode).toBe(200);
    // The desk gets the signature back and checks it itself (SPA verify-join).
    expect(q.json().requests).toEqual([{ account: user.address.toLowerCase(), name: "Sara", createdAt: NOW, issuedAt: NOW, signature: expect.stringMatching(/^0x[0-9a-f]{130}$/) }]);
    const d = await a.inject({ method: "POST", url: "/members/queue", payload: { ...(await access()), dismiss: user.address } });
    expect(d.json().requests).toEqual([]);
  });

  it("carries the account's consent to the desk, and drops it when a later request has none", async () => {
    const a = app();
    const consent = { deadline: NOW + 86400, signature: `0x${"ab".repeat(65)}` };
    await a.inject({ method: "POST", url: "/members/join", payload: { ...(await join()), consent } });
    const proof = await access();
    const q = async () => (await a.inject({ method: "POST", url: "/members/queue", payload: proof })).json().requests[0];
    expect((await q()).consent).toEqual(consent);
    await a.inject({ method: "POST", url: "/members/join", payload: await join(user, "Sara again") });
    expect(await q()).not.toHaveProperty("consent");
    const bad = { ...(await join(user, "Third")), consent: { deadline: -1, signature: "0x12" } };
    expect((await a.inject({ method: "POST", url: "/members/join", payload: bad })).statusCode).toBe(400);
  });

  it("a dismiss consumes its desk-access signature (no replayed wipes)", async () => {
    const a = app();
    await a.inject({ method: "POST", url: "/members/join", payload: await join() });
    const proof = await access();
    expect((await a.inject({ method: "POST", url: "/members/queue", payload: { ...proof, dismiss: stranger.address } })).statusCode).toBe(200);
    const replay = await a.inject({ method: "POST", url: "/members/queue", payload: { ...proof, dismiss: user.address } });
    expect(replay.statusCode).toBe(409);
    // Reads with the same proof still work, and the entry survived the replay.
    const q = await a.inject({ method: "POST", url: "/members/queue", payload: proof });
    expect(q.json().requests).toHaveLength(1);
  });

  it("nobody can queue an account they don't control", async () => {
    const r = await app().inject({ method: "POST", url: "/members/join", payload: await join(stranger) });
    expect(r.statusCode).toBe(401);
  });

  it("only the sarraf reads its queue, and only with a fresh proof", async () => {
    const a = app();
    await a.inject({ method: "POST", url: "/members/join", payload: await join() });
    expect((await a.inject({ method: "POST", url: "/members/queue", payload: await access(stranger) })).statusCode).toBe(401);
    expect((await a.inject({ method: "POST", url: "/members/queue", payload: await access(sarraf, NOW - 3600) })).statusCode).toBe(401);
  });

  it("the typed name is deleted once the sarraf added the account, and after 30 days without an answer", async () => {
    const db = openDb(":memory:");
    let t = NOW;
    const a = app(db, () => t);
    const names = () => (db.prepare(`SELECT name FROM join_requests`).all() as { name: string }[]).map((r) => r.name);
    await a.inject({ method: "POST", url: "/members/join", payload: await join() });
    expect(purgeJoinRequests(db, t)).toBe(0);
    onChain(db, 10, "MemberAdded", { sarraf: stranger.address });
    expect(purgeJoinRequests(db, t)).toBe(0); // with another sarraf: the request stands
    onChain(db, 11, "MemberLeft", { sarraf: stranger.address, nextSarraf: sarraf.address });
    onChain(db, 12, "MemberAdded", { sarraf: sarraf.address });
    expect(purgeJoinRequests(db, t)).toBe(1); // approved, whatever the desk app did
    expect(names()).toEqual([]);

    onChain(db, 13, "MemberRemoved", { sarraf: sarraf.address });
    await a.inject({ method: "POST", url: "/members/join", payload: await join(user, "Second") });
    expect(names()).toEqual(["Second"]);
    expect(purgeJoinRequests(db, NOW + JOIN_REQUEST_TTL_SECONDS - 1)).toBe(0);
    t = NOW + JOIN_REQUEST_TTL_SECONDS;
    // Reading the queue drops it too, should the timer be late.
    const q = await a.inject({ method: "POST", url: "/members/queue", payload: await access(sarraf, t) });
    expect(q.json().requests).toEqual([]);
    expect(names()).toEqual([]);
  });

  it("added and gone again before the purge looks: the name goes too, a later request stays", async () => {
    const db = openDb(":memory:");
    const a = app(db);
    const ask = async (name: string) => a.inject({ method: "POST", url: "/members/join", payload: await join(user, name) });
    await ask("First");
    onChain(db, 10, "MemberAdded", { sarraf: sarraf.address });
    onChain(db, 11, "MemberRemoved", { sarraf: sarraf.address });
    expect(purgeJoinRequests(db, NOW)).toBe(1);
    await ask("Again"); // asked after all that
    expect(purgeJoinRequests(db, NOW)).toBe(0);
    // The same through a move of the account by its recovery.
    onChain(db, 12, "MemberRehomed", { fromSarraf: stranger.address, toSarraf: sarraf.address });
    onChain(db, 13, "MemberLeft", { sarraf: sarraf.address, nextSarraf: stranger.address });
    expect(purgeJoinRequests(db, NOW)).toBe(1);
  });

  it("a deleted name is in no file: neither the database nor its log", async () => {
    const dir = mkdtempSync(path(tmpdir(), "members-"));
    const file = path(dir, "indexer.db");
    const db = openDb(file);
    const a = app(db);
    const onDisk = (name: string) => [file, `${file}-wal`].some((f) => existsSync(f) && readFileSync(f).includes(name));
    const ask = async (name: string) => a.inject({ method: "POST", url: "/members/join", payload: await join(user, name) });
    try {
      await ask("Canary-Typo");
      await ask("Canary-Added");
      expect(onDisk("Canary-Added")).toBe(true);
      onChain(db, 10, "MemberAdded", { sarraf: sarraf.address });
      expect(purgeJoinRequests(db, NOW)).toBe(1);
      expect([onDisk("Canary-Typo"), onDisk("Canary-Added")]).toEqual([false, false]);

      // Dismissed by the desk: gone with the next purge, which has nothing else to do.
      onChain(db, 11, "MemberRemoved", { sarraf: sarraf.address });
      await ask("Canary-Dismissed");
      await a.inject({ method: "POST", url: "/members/queue", payload: { ...(await access()), dismiss: user.address } });
      expect(purgeJoinRequests(db, NOW)).toBe(0);
      expect(onDisk("Canary-Dismissed")).toBe(false);

      // A backup is reading: the purge does not wait for it, and the next one empties the log.
      await ask("Canary-Backup");
      const backup = new Database(file, { readonly: true });
      backup.exec("BEGIN");
      backup.prepare(`SELECT name FROM join_requests`).all();
      const from = Date.now();
      expect(purgeJoinRequests(db, NOW + JOIN_REQUEST_TTL_SECONDS)).toBe(1);
      expect(Date.now() - from).toBeLessThan(2_000);
      expect(onDisk("Canary-Backup")).toBe(true);
      backup.close();
      expect(purgeJoinRequests(db, NOW + JOIN_REQUEST_TTL_SECONDS)).toBe(0);
      expect(onDisk("Canary-Backup")).toBe(false);
      expect(db.pragma("busy_timeout", { simple: true })).toBe(5_000); // as before
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an over-long name", async () => {
    const r = await app().inject({ method: "POST", url: "/members/join", payload: await join(user, "x".repeat(65)) });
    expect(r.statusCode).toBe(400);
  });
});

describe("join queue from before signatures were kept", () => {
  it("gains the column; old rows stay unverifiable (null)", () => {
    const db = openDb(":memory:");
    db.exec(`CREATE TABLE join_requests (account TEXT NOT NULL, sarraf TEXT NOT NULL, name TEXT NOT NULL,
      issued_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (account, sarraf))`);
    db.prepare(`INSERT INTO join_requests VALUES ('0xa', '0xb', 'Old', 1, 1)`).run();
    setLastBlock(db, 7n);
    initMembersSchema(db);
    setLastBlock(db, 9n);
    initMembersSchema(db);
    // What the chain says from now on ends it.
    expect(db.prepare(`SELECT signature, seen_block FROM join_requests`).get()).toEqual({ signature: null, seen_block: 7 });
  });
});
