// The desk's join queue: only the account can queue itself; only the sarraf can read its queue.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildDeskAccessTypedData, buildJoinRequestTypedData } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { initMembersSchema, registerMembersRoutes } from "../src/members.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const NOW = 1_800_000_000;
const user = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const stranger = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

function app() {
  const db = openDb(":memory:");
  initMembersSchema(db);
  const a = Fastify();
  registerMembersRoutes(a, { db, chainId: CHAIN, guard: GUARD, chain: { verifyTypedData: (x: any) => verifyTypedData(x) }, now: () => NOW, codeOf: () => "123456" });
  return a;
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
    expect(sent.json()).toEqual({ ok: true, code: "123456" }); // newcomer and desk compare it
    const q = await a.inject({ method: "POST", url: "/members/queue", payload: await access() });
    expect(q.statusCode).toBe(200);
    // The desk gets the signature back and checks it itself (SPA verify-join).
    expect(q.json().requests).toEqual([{ account: user.address.toLowerCase(), name: "Sara", createdAt: NOW, issuedAt: NOW, signature: expect.stringMatching(/^0x[0-9a-f]{130}$/), code: "123456" }]);
    const d = await a.inject({ method: "POST", url: "/members/queue", payload: { ...(await access()), dismiss: user.address } });
    expect(d.json().requests).toEqual([]);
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
    initMembersSchema(db);
    initMembersSchema(db);
    expect(db.prepare(`SELECT signature FROM join_requests`).get()).toEqual({ signature: null });
  });
});
