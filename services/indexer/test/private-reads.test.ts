// Per-person history reads need a read session: self, the member's home
// sarraf, or the maintainer. Everyone else gets 401 (no session) / 403.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildRampSessionTypedData } from "@dovizir/sdk";
import { openDb, upsertEvents } from "../src/db.js";
import { initRampSchema } from "../src/ramp-store.js";
import { registerRampRoutes } from "../src/ramp-routes.js";
import { registerPrivateReads } from "../src/private-reads.js";
import { claimHandle, initDirectorySchema } from "../src/directory.js";
import { partyOf } from "../src/labels.js";
import { createSeal, initSealedPaySchema } from "../src/sealed-pay.js";
import { membersOf } from "../src/derive.js";
import { allEvents, type DB } from "../src/db.js";
import type { IndexedEvent } from "../src/types.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const NOW = 1_800_000_000;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const member = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const otherSarraf = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const maintainer = privateKeyToAccount("0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a");
const lc = (a: string) => a.toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";

let li = 0;
const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>, block: number): IndexedEvent => ({
  contract, event, args, blockNumber: block, blockTime: NOW - 100 + block, logIndex: li++, txHash: `0x${block.toString(16).padStart(64, "0")}`,
});
const tranche = BigInt(sarraf.address).toString();

function deps(db: DB) {
  initDirectorySchema(db);
  const isSarraf = (a: string) => membersOf(allEvents(db), a).length > 0 || a.toLowerCase() === lc(sarraf.address);
  return { isSarraf, partyOf: (a: string) => partyOf({ db, isSarraf, sarrafName: () => "Golestan" }, a), now: () => NOW };
}

function setup(o: { maintainer?: () => Promise<string | null> } = {}) {
  const db = openDb(":memory:");
  initRampSchema(db);
  upsertEvents(db, [
    ev("reservePool", "Deposited", { sarraf: lc(sarraf.address), amount: "9000000" }, 1),
    ev("memberRegistry", "MemberAdded", { member: lc(member.address), sarraf: lc(sarraf.address) }, 1),
    ev("iouToken", "TransferSingle", { operator: ZERO, from: ZERO, to: lc(member.address), id: tranche, value: "5000000" }, 2),
    ev("iouToken", "TransferSingle", { operator: ZERO, from: lc(member.address), to: lc(otherSarraf.address), id: tranche, value: "1000000" }, 3),
  ]);
  const app = Fastify();
  const chain = { verifyTypedData: (x: any) => verifyTypedData(x) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const { reader } = registerRampRoutes(app, { db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, isCertified: () => true });
  registerPrivateReads(app, { db, reader, ...deps(db), maintainer: o.maintainer ?? (async () => maintainer.address) });
  return app;
}

async function login(app: ReturnType<typeof setup>, signer: PrivateKeyAccount) {
  const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
  const signature = await signer.signTypedData(
    buildRampSessionTypedData({ party: signer.address, purpose: "ramp-read", nonce }, CHAIN, GUARD) as never,
  );
  const r = await app.inject({ method: "POST", url: "/session", payload: { party: signer.address, nonce, signature } });
  expect(r.statusCode).toBe(200);
  return { authorization: `Bearer ${r.json().token}` };
}

const paths = (m: string, s: string) => [`/member/${m}`, `/member/${m}/activity`, `/sarraf/${s}/activity`];

describe("private reads: who may read whose history", () => {
  it("no session: 401 on all three; a bad address is still 400", async () => {
    const app = setup();
    for (const url of paths(member.address, sarraf.address)) expect((await app.inject({ url })).statusCode, url).toBe(401);
    expect((await app.inject({ url: "/member/0x1234" })).statusCode).toBe(400);
    expect((await app.inject({ url: "/member/0x1234", headers: { authorization: "Bearer nope" } })).statusCode).toBe(400);
  });

  it("a member reads its own data, not another account's or a desk ledger", async () => {
    const app = setup();
    const h = await login(app, member);
    const own = await app.inject({ url: `/member/${member.address}/activity`, headers: h });
    expect(own.statusCode).toBe(200);
    expect(own.json().transfers.map((t: { direction: string }) => t.direction)).toEqual(["out", "in"]);
    expect((await app.inject({ url: `/member/${member.address}`, headers: h })).statusCode).toBe(200);
    expect((await app.inject({ url: `/member/${otherSarraf.address}/activity`, headers: h })).statusCode).toBe(403);
    expect((await app.inject({ url: `/sarraf/${sarraf.address}/activity`, headers: h })).statusCode).toBe(403);
  });

  it("a sarraf reads its own members and its own ledger; not another desk's members or ledger", async () => {
    const app = setup();
    const h = await login(app, sarraf);
    expect((await app.inject({ url: `/member/${member.address}`, headers: h })).statusCode).toBe(200);
    expect((await app.inject({ url: `/member/${member.address}/activity`, headers: h })).statusCode).toBe(200);
    expect((await app.inject({ url: `/member/${sarraf.address}`, headers: h })).statusCode).toBe(200); // itself
    const ledger = await app.inject({ url: `/sarraf/${sarraf.address}/activity`, headers: h });
    expect(ledger.statusCode).toBe(200);
    expect(ledger.json().circulation.length).toBeGreaterThan(0);

    const o = await login(app, otherSarraf);
    expect((await app.inject({ url: `/member/${member.address}/activity`, headers: o })).statusCode).toBe(403);
    expect((await app.inject({ url: `/sarraf/${sarraf.address}/activity`, headers: o })).statusCode).toBe(403);
    expect((await app.inject({ url: `/sarraf/${otherSarraf.address}/activity`, headers: o })).statusCode).toBe(200);
  });

  it("the maintainer reads all; an unknown maintainer (RPC down) grants nothing extra", async () => {
    const app = setup();
    const h = await login(app, maintainer);
    for (const url of paths(member.address, sarraf.address)) expect((await app.inject({ url, headers: h })).statusCode, url).toBe(200);

    const down = setup({ maintainer: async () => { throw new Error("rpc down"); } });
    const hd = await login(down, maintainer);
    for (const url of paths(member.address, sarraf.address)) expect((await down.inject({ url, headers: hd })).statusCode, url).toBe(403);
  });

  it("a removed member is no longer readable by its former sarraf", async () => {
    const db2 = openDb(":memory:");
    initRampSchema(db2);
    upsertEvents(db2, [
      ev("memberRegistry", "MemberAdded", { member: lc(member.address), sarraf: lc(sarraf.address) }, 1),
      ev("memberRegistry", "MemberRemoved", { member: lc(member.address), sarraf: lc(sarraf.address) }, 4),
    ]);
    const app2 = Fastify();
    const chain = { verifyTypedData: (x: any) => verifyTypedData(x) }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const { reader } = registerRampRoutes(app2, { db: db2, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, isCertified: () => true });
    registerPrivateReads(app2, { db: db2, reader, ...deps(db2), maintainer: async () => maintainer.address });
    const h2 = await login(app2, sarraf);
    expect((await app2.inject({ url: `/member/${member.address}`, headers: h2 })).statusCode).toBe(403);
  });
});

describe("addresses and transactions are for the sarraf and the maintainer only", () => {
  const ADDRESS_OR_HASH = /0x[0-9a-fA-F]{40}/;

  it("a member's own history names the other side and carries no address or hash", async () => {
    const app = setup();
    const h = await login(app, member);
    const activity = (await app.inject({ url: `/member/${member.address}/activity`, headers: h })).json();
    expect(JSON.stringify(activity.transfers)).not.toMatch(ADDRESS_OR_HASH);
    expect(activity.transfers.map((t: { party: { kind: string } }) => t.party.kind)).toEqual(["member", "protocol"]);
    const view = (await app.inject({ url: `/member/${member.address}`, headers: h })).json();
    expect(JSON.stringify(view.history)).not.toMatch(ADDRESS_OR_HASH);
  });

  it("a sarraf does not get the address of the stranger its customer paid; the maintainer does", async () => {
    const app = setup();
    const url = `/member/${member.address}/activity`;
    const stranger = lc(otherSarraf.address); // in this setup: neither a customer nor a sarraf
    const mine = (await app.inject({ url, headers: await login(app, sarraf) })).json();
    expect(JSON.stringify(mine)).not.toContain(stranger);
    expect(mine.transfers[0]).not.toHaveProperty("txHash");
    expect(mine.transfers[0].party).toEqual({ kind: "member", handle: null });
    expect(mine.transfers[1]).toMatchObject({ counterparty: ZERO, txHash: expect.stringMatching(/^0x/) });
    const ledger = await app.inject({ url: `/sarraf/${sarraf.address}/activity`, headers: await login(app, sarraf) });
    expect(ledger.body).not.toContain(stranger);
    // Its own customer is named; the stranger's share is a row without a name.
    expect(ledger.json().circulation).toEqual([
      { holder: lc(member.address), balance: "4000000", member: true },
      { balance: "1000000", member: false },
    ]);
    const all = (await app.inject({ url, headers: await login(app, maintainer) })).json();
    expect(all.transfers[0]).toMatchObject({ counterparty: stranger, txHash: expect.stringMatching(/^0x/) });
  });

  it("the other side's @handle is shown", async () => {
    const db = openDb(":memory:");
    const d = deps(db);
    claimHandle(db, otherSarraf.address, "bahar-shop", NOW);
    expect(d.partyOf(otherSarraf.address)).toEqual({ kind: "member", handle: "bahar-shop" });
  });

  it("public books list no member addresses; the desk itself and the maintainer get them", async () => {
    const app = setup();
    for (const url of [`/sarraf/${sarraf.address}`, "/snapshot"]) {
      const anon = (await app.inject({ url })).body;
      expect(anon.toLowerCase(), url).not.toContain(lc(member.address));
      for (const who of [sarraf, maintainer]) {
        const full = (await app.inject({ url, headers: await login(app, who) })).body;
        expect(full.toLowerCase(), url).toContain(lc(member.address));
      }
      const stranger = (await app.inject({ url, headers: await login(app, otherSarraf) })).body;
      expect(stranger.toLowerCase(), url).not.toContain(lc(member.address));
    }
    expect((await app.inject({ url: `/sarraf/${sarraf.address}` })).json().memberCount).toBe(1);
  });

  it("a sarraf that is not certified is listed to itself and the maintainer only", async () => {
    const app = setup();
    const listed = async (headers = {}) => (await app.inject({ url: "/snapshot", headers })).json().sarrafs.map((s: { sarraf: string }) => s.sarraf);
    expect(await listed()).toEqual([]);
    expect(await listed(await login(app, member))).toEqual([]);
    expect(await listed(await login(app, sarraf))).toEqual([lc(sarraf.address)]);
    expect(await listed(await login(app, maintainer))).toEqual([lc(sarraf.address)]);
  });
});

describe("a @handle or an account, both only for who may link them", () => {
  const sara = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba");
  const SEALED = "0x5ea1ed0000000000000000000000000000005ea1";
  const other = BigInt(otherSarraf.address).toString();
  const move = (from: string, to: string, id: string, value: string, block: number) =>
    ev("iouToken", "TransferSingle", { operator: lc(from), from: lc(from), to: lc(to), id, value }, block);
  /** `ours`: this server made the seal; otherwise somebody made it from an account they know. */
  const sealedPayment = (db: DB, payer: string, id: string, value: string, block: number, ours = true) => {
    initSealedPaySchema(db);
    const seal = ours
      ? createSeal(db, { chainId: CHAIN, contract: SEALED }, { payer, recipient: sara.address, id: BigInt(id), amount: BigInt(value) }, NOW)!
      : `0x${block.toString(16).padStart(64, "0")}`;
    return [
      move(payer, SEALED, id, value, block),
      ev("sealedPay", "Paid", { payer: lc(payer), seal, id, amount: value, refundAt: "9" }, block),
      move(SEALED, sara.address, id, value, block + 1),
      ev("sealedPay", "Delivered", { payer: lc(payer), seal, to: lc(sara.address) }, block + 1),
    ];
  };

  /** @sara-k is otherSarraf's customer. The member and its desk both dealt with her: straight, and by her name. */
  function dealings() {
    const db = openDb(":memory:");
    initRampSchema(db);
    upsertEvents(db, [
      ev("memberRegistry", "MemberAdded", { member: lc(member.address), sarraf: lc(sarraf.address) }, 1),
      ev("memberRegistry", "MemberAdded", { member: lc(sara.address), sarraf: lc(otherSarraf.address) }, 1),
      move(ZERO, member.address, tranche, "9000000", 2),
      move(member.address, sara.address, tranche, "1000000", 3),
      ...sealedPayment(db, member.address, tranche, "2000000", 4),
      move(sara.address, member.address, tranche, "500000", 6),
      move(sarraf.address, sara.address, tranche, "3000000", 7),
      ...sealedPayment(db, sarraf.address, other, "4000000", 8),
      ev("reservePool", "Redeemed", { sarraf: lc(sarraf.address), holder: lc(sara.address), amount: "700000", fee: "1" }, 10),
      move(otherSarraf.address, sara.address, other, "800000", 11),
      ...sealedPayment(db, member.address, tranche, "600000", 12, false),
      ...sealedPayment(db, sarraf.address, other, "900000", 14, false),
    ]);
    const app = Fastify();
    const chain = { verifyTypedData: (x: any) => verifyTypedData(x) }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const { reader } = registerRampRoutes(app, { db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, isCertified: () => true });
    registerPrivateReads(app, { db, reader, ...deps(db), maintainer: async () => maintainer.address });
    claimHandle(db, sara.address, "sara-k", NOW);
    const read = async (who: PrivateKeyAccount, url: string) => (await app.inject({ url, headers: await login(app, who) })).json();
    return read;
  }
  type Row = { amount: string; party?: { kind: string; handle?: string | null }; counterparty?: string; txHash?: string };
  /** amount → what the row says about the other side. */
  const sides = (rows: Row[]) =>
    Object.fromEntries(rows.map((r) => [r.amount, [r.party?.handle ?? null, r.counterparty ?? null, !!r.txHash]]));
  const her = lc(sara.address);

  it("a member: the name of whom it paid by name; of anybody else, that it is a member", async () => {
    const read = dealings();
    for (const [url, list] of [[`/member/${member.address}`, "history"], [`/member/${member.address}/activity`, "transfers"]] as const) {
      const rows = (await read(member, url))[list] as Row[];
      expect(sides(rows), url).toEqual({
        500000: [null, null, false], // straight, in
        2000000: ["sara-k", null, false], // sealed
        1000000: [null, null, false], // straight, out
        600000: [null, null, false], // through a seal this server did not make
        9000000: [null, null, false], // issued
      });
      expect(rows.map((r) => r.party!.kind)).toContain("member");
      expect(JSON.stringify(rows)).not.toContain(her);
    }
  });

  it("the member's desk: of somebody else's customer, only that it is a member", async () => {
    const read = dealings();
    const rows = (await read(sarraf, `/member/${member.address}/activity`)).transfers as Row[];
    expect(sides(rows)).toMatchObject({ 500000: [null, null, false], 2000000: [null, null, false], 1000000: [null, null, false], 600000: [null, null, false] });
    expect(JSON.stringify(rows)).not.toContain(her);
    expect(JSON.stringify(rows)).not.toContain("sara-k");
  });

  it("a desk: the account of whom it dealt with directly, the name of whom it paid by name, neither of who redeemed", async () => {
    const read = dealings();
    const ledger = (await read(sarraf, `/sarraf/${sarraf.address}/activity`)).history as Row[];
    expect(sides(ledger)).toEqual({ 3000000: [null, her, true], 700000: [null, null, false] }); // its own hawala only
    for (const [url, list] of [[`/member/${sarraf.address}`, "history"], [`/member/${sarraf.address}/activity`, "transfers"]] as const)
      expect(sides((await read(sarraf, url))[list])).toEqual({ 3000000: [null, her, true], 4000000: ["sara-k", null, false], 900000: [null, her, true] });
  });

  it("her own sarraf and the maintainer: both", async () => {
    const read = dealings();
    const hers = (await read(otherSarraf, `/sarraf/${otherSarraf.address}/activity`)).history as Row[];
    expect(sides(hers)).toEqual({ 800000: ["sara-k", her, true] });
    const all = (await read(maintainer, `/member/${member.address}/activity`)).transfers as Row[];
    expect(sides(all)).toMatchObject({ 500000: ["sara-k", her, true], 2000000: ["sara-k", her, true], 1000000: ["sara-k", her, true] });
  });
});
