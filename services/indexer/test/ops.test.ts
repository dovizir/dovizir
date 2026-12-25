// GET /admin/ops: maintainer read session only; every section derived right.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildRampSessionTypedData } from "@dovizir/sdk";
import { openDb, setLastBlock, upsertEvents } from "../src/db.js";
import { registerRampRoutes } from "../src/ramp-routes.js";
import { DEFAULT_SARRAF_CAP, opsFromEvents, pushLookup, registerOpsRoutes, type OpsChain } from "../src/ops.js";
import type { IndexedEvent } from "../src/types.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const NOW = 1_800_000_000;
const DAY = 86_400;
const maintainer = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const stranger = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

const S1 = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const S2 = "0x976ea74026e726554db657fa54763abd0c3a0aa9";
const M1 = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const M2 = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const M3 = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const PM = "0x1111111111111111111111111111111111111111";
const EP = "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789";
const EXEC = "0x2222222222222222222222222222222222222222";
const UTIL = "0x4444444444444444444444444444444444444444";
const FUND = "0x5555555555555555555555555555555555555555";
const E18 = 10n ** 18n;

let seq = 0;
function ev(contract: IndexedEvent["contract"], event: string, args: Record<string, string>, blockTime: number, txHash?: string): IndexedEvent {
  const i = seq++;
  return { contract, event, blockNumber: 100 + i, blockTime, logIndex: i, txHash: txHash ?? `0x${(i + 1).toString(16).padStart(64, "0")}`, args };
}
const op = (sender: string, cost: bigint, t: number, sarraf?: string, success = true): IndexedEvent[] => {
  const tx = `0x${(9000 + seq).toString(16).padStart(64, "0")}`;
  const out = [ev("entryPoint", "UserOperationEvent", { userOpHash: tx, sender, paymaster: PM, nonce: "0", success: String(success), actualGasCost: cost.toString(), actualGasUsed: "100000" }, t, tx)];
  if (sarraf !== undefined) out.unshift(ev("paymaster", "Sponsored", { sender, sarraf, actualGasCost: (cost - 1n).toString() }, t, tx));
  return out;
};

function fixture(): IndexedEvent[] {
  seq = 0;
  const T0 = NOW - 30 * DAY;
  return [
    // S1: 600k backing (certified), S2: 400k backing (certified, later drops into the band)
    ev("reservePool", "Deposited", { sarraf: S1, amount: "600000000000" }, T0),
    ev("reservePool", "Deposited", { sarraf: S2, amount: "400000000000" }, T0),
    ev("sarrafRegistry", "Certified", { sarraf: S1 }, T0 + 1),
    ev("sarrafRegistry", "Certified", { sarraf: S2 }, T0 + 1),
    ev("memberRegistry", "MemberAdded", { member: M1, sarraf: S1 }, T0 + 2),
    ev("memberRegistry", "MemberAdded", { member: M2, sarraf: S2 }, T0 + 2),
    ev("memberRegistry", "MemberAdded", { member: M3, sarraf: S1 }, T0 + 2),
    ev("handleRegistry", "HandleClaimed", { account: M1, handle: "ali" }, T0 + 3),
    ev("handleRegistry", "HandleClaimed", { account: M2, handle: "old" }, T0 + 3),
    ev("handleRegistry", "HandleReleased", { account: M2, handle: "old", by: M2 }, T0 + 4),
    ev("reservePool", "Issued", { sarraf: S1, to: M1, amount: "75000000000" }, T0 + 5), // 75% of $100k
    ev("reservePool", "Issued", { sarraf: S2, to: M2, amount: "200000000000" }, T0 + 5),
    // S2 drains to 210k ten days ago: floor = 810k/5 = 162k... keep it in band below:
    ev("reservePool", "Redeemed", { sarraf: S2, to: M2, amount: "190000000000" }, NOW - 10 * DAY),
    // guard: S1 has a 200k override, then a pause that ended 2 days ago
    ev("protocolGuard", "SarrafCapSet", { sarraf: S1, cap: "200000000000" }, T0 + 6),
    ev("protocolGuard", "Paused", { until: String(NOW - 5 * DAY + 72 * 3600) }, NOW - 5 * DAY),
    ev("protocolGuard", "Unpaused", {}, NOW - 4 * DAY),
    // recoveries: M1 pending (10h left), M2 cancelled, M3 executable (delay over)
    ev("recoveryModule", "RecoveryInitiated", { account: M1, sarraf: S1, x: "0x01", y: "0x02", readyAt: String(NOW + 10 * 3600) }, NOW - 62 * 3600),
    ev("recoveryModule", "RecoveryInitiated", { account: M2, sarraf: S2, x: "0x01", y: "0x02", readyAt: String(NOW + 50 * 3600) }, NOW - 22 * 3600),
    ev("recoveryModule", "RecoveryCancelled", { account: M2 }, NOW - 20 * 3600),
    ev("recoveryModule", "RecoveryInitiated", { account: M3, sarraf: S1, x: "0x01", y: "0x02", readyAt: String(NOW - 3600) }, NOW - 73 * 3600),
    // treasury: #0 executed, #1 pending
    ev("feeTreasury", "PayoutProposed", { id: "0", to: S1, amount: "5000000", readyAt: String(NOW - DAY), reason: "old" }, NOW - 8 * DAY),
    ev("feeTreasury", "PayoutExecuted", { id: "0", to: S1, amount: "5000000" }, NOW - DAY),
    ev("feeTreasury", "PayoutProposed", { id: "1", to: S2, amount: "7000000", readyAt: String(NOW + 6 * DAY), reason: "dev grant" }, NOW - DAY + 10),
    // gas: 8 days ago (ignored), 3 days ago (7d only), today; one op with no Sponsored (attributed by sponsor)
    ...op(M1, 9n * E18, NOW - 8 * DAY, S1),
    ...op(M1, 2n * E18, NOW - 3 * DAY, S1),
    ...op(M2, 1n * E18, NOW - 3 * DAY, S2),
    ...op(M1, 1n * E18, NOW - 3600, S1),
    ...op(M2, 3n * E18, NOW - 3600, undefined, false),
    ...op(M1, 1n * E18, NOW - 600, "0x0000000000000000000000000000000000000000"), // recovery veto
  ];
}

describe("opsFromEvents", () => {
  const o = opsFromEvents(fixture(), NOW, { names: { [S1]: "Golestan" }, push: (a) => a === M1 });

  it("lists only pending recoveries, soonest first, with handle and push", () => {
    expect(o.recoveries.map((r) => r.account)).toEqual([M3, M1]);
    const [m3, m1] = o.recoveries;
    expect(m3).toMatchObject({ status: "executable", secondsLeft: 0, sarraf: S1, sarrafName: "Golestan", handle: null, push: false });
    expect(m1).toMatchObject({ status: "pending", secondsLeft: 10 * 3600, handle: "ali", push: true, startedAt: NOW - 62 * 3600 });
  });

  it("gas windows, per-sarraf attribution and burn rate", () => {
    expect(o.gas.d7).toEqual({ ops: 5, failed: 1, gas: (8n * E18).toString() });
    expect(o.gas.d1).toEqual({ ops: 3, failed: 1, gas: (5n * E18).toString() });
    const by = Object.fromEntries(o.gas.perSarraf.map((r) => [r.sarraf, r]));
    expect(by[S1].d7.gas).toBe((3n * E18).toString());
    expect(by[S2].d7).toEqual({ ops: 2, failed: 1, gas: (4n * E18).toString() }); // unsponsored M2 op → its sponsor S2
    expect(by["0x0000000000000000000000000000000000000000"].d1.ops).toBe(1);
    expect(o.gas.perSarraf[0].sarraf).toBe(S2); // top by 7d gas
    // max(7d/7, 24h): today's 5 CELO beats the 8/7 average
    expect(o.gas.burnPerDay).toBe((5n * E18).toString());
  });

  it("pending payouts only", () => {
    expect(o.payouts).toHaveLength(1);
    expect(o.payouts[0]).toMatchObject({ id: "1", to: S2, amount: "7000000", reason: "dev grant", secondsLeft: 6 * DAY });
  });

  it("protocol: TVL, caps, utilisation, pause cooldown, floor band", () => {
    const p = o.protocol;
    expect(p.tvl).toBe("810000000000");
    expect(p.outstanding).toBe("85000000000");
    expect(p.certifiedCount).toBe(2);
    const s1 = p.sarrafs.find((s) => s.sarraf === S1)!;
    const s2 = p.sarrafs.find((s) => s.sarraf === S2)!;
    expect(s1).toMatchObject({ cap: "200000000000", utilisationBps: 3750, name: "Golestan" });
    expect(s2.cap).toBe(DEFAULT_SARRAF_CAP.toString());
    expect(s2.utilisationBps).toBe(0); // no default sarraf cap: nothing to use up
    // floor = 810k / 5 = 162k; S2's 7-day TWAB is 210k → certified band. S1 600k → certified.
    expect(p.floor).toBe("162000000000");
    expect(p.nearFloor).toEqual([]);
    expect(p.pause).toEqual({ paused: false, pausedUntil: NOW - 4 * DAY, cooldownEndsAt: NOW + 3 * DAY, canPause: false });
  });

  it("a certified sarraf whose TWAB slips under the floor is near-floor", () => {
    const evs = fixture();
    evs.push(ev("reservePool", "Redeemed", { sarraf: S2, to: M2, amount: "60000000000" }, NOW - 8 * DAY)); // 150k < 162k... floor now 750k/5=150k
    evs.push(ev("reservePool", "Redeemed", { sarraf: S2, to: M2, amount: "10000000000" }, NOW - 8 * DAY)); // 140k vs floor 148k
    const p = opsFromEvents(evs, NOW).protocol;
    expect(p.floor).toBe("148000000000");
    expect(p.sarrafs.find((s) => s.sarraf === S2)!.band).toBe("at-risk");
    expect(p.nearFloor).toEqual([S2]);
  });
});

describe("pushLookup", () => {
  it("is null without the table, a set lookup with it", () => {
    const db = openDb(":memory:");
    expect(pushLookup(db)).toBeNull();
    db.exec("CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, account TEXT NOT NULL)");
    db.prepare("INSERT INTO push_subscriptions VALUES ('https://p/1', ?)").run(M1.toUpperCase().replace("0X", "0x"));
    const f = pushLookup(db)!;
    expect(f(M1)).toBe(true);
    expect(f(M2)).toBe(false);
  });
});

// ------------------------------------------------------------------ route

function setup(opts: { maint?: () => Promise<string | null>; chain?: Partial<OpsChain> } = {}) {
  const db = openDb(":memory:");
  upsertEvents(db, fixture());
  setLastBlock(db, 990n);
  const dir = mkdtempSync(join(tmpdir(), "ops-"));
  const profilesPath = join(dir, "sarraf-profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ [S1]: { name: "Golestan", listed: true, issuedAt: 1 } }));
  const app = Fastify();
  const { reader } = registerRampRoutes(app, {
    db,
    chainId: CHAIN,
    guard: GUARD,
    chain: { verifyTypedData: (x: any) => verifyTypedData(x) }, // eslint-disable-line @typescript-eslint/no-explicit-any
    now: () => NOW,
    isCertified: () => false,
  });
  const chain: OpsChain = {
    head: async () => 1000n,
    paymasterInfo: async () => ({ deposit: 50n * E18, staked: true, stake: E18, unstakeDelaySec: 86400, withdrawTime: 0 }),
    balance: async (a) => (a === EXEC ? 7n * E18 : 30n * E18),
    fund: async () => ({ total: 100n, overseeing: 50n, maintenance: 50n }),
    issuance: async (sarrafs) => ({
      totalIssued: 11n,
      activatedAt: 5,
      deployedAt: 1,
      rateBps: 10,
      treasuryBalance: 3n,
      sarrafs: sarrafs.map((sarraf) => ({ sarraf, issuedBeforeFee: 2n, earlyAdopter: false, exempt: false })),
    }),
    ...opts.chain,
  };
  registerOpsRoutes(app, {
    db,
    chainId: CHAIN,
    startBlock: 0n,
    profilesPath,
    reader,
    maintainer: opts.maint ?? (async () => maintainer.address),
    addresses: { paymaster: PM, entryPoint: EP, feeTreasury: GUARD, insuranceFund: FUND, recoveryModule: GUARD, executor: EXEC, utility: UTIL },
    chain,
    now: () => NOW,
  });
  return { app };
}

async function token(app: ReturnType<typeof Fastify>, signer: PrivateKeyAccount): Promise<string> {
  const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
  const signature = await signer.signTypedData(
    buildRampSessionTypedData({ party: signer.address, purpose: "ramp-read", nonce }, CHAIN, GUARD) as never,
  );
  const r = await app.inject({ method: "POST", url: "/session", payload: { party: signer.address, nonce, signature } });
  expect(r.statusCode).toBe(200);
  return r.json().token;
}

describe("GET /admin/ops", () => {
  it("401 without a session, 401 with a bogus token", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/admin/ops" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
  });

  it("403 for a session that is not the maintainer's", async () => {
    const { app } = setup();
    const t = await token(app, stranger);
    expect((await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(403);
  });

  it("503 when the maintainer cannot be read (fails closed)", async () => {
    const { app } = setup({ maint: async () => { throw new Error("rpc down"); } });
    const t = await token(app, maintainer);
    expect((await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(503);
  });

  it("the maintainer gets every section", async () => {
    const { app } = setup();
    const t = await token(app, maintainer);
    const r = await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: `Bearer ${t}` } });
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.pushTracked).toBe(false);
    expect(j.recoveries.map((x: { account: string; push: unknown }) => [x.account, x.push])).toEqual([[M3, null], [M1, null]]);
    expect(j.recoveries[1].sarrafName).toBe("Golestan");
    expect(j.paymaster).toMatchObject({ deposit: (50n * E18).toString(), staked: true, stake: E18.toString(), daysLeft: 10 });
    expect(j.wallets).toEqual([
      { role: "executor", address: EXEC, balance: (7n * E18).toString(), error: null },
      { role: "utility", address: UTIL, balance: (30n * E18).toString(), error: null },
    ]);
    expect(j.treasury.pending).toHaveLength(1);
    expect(j.treasury.pendingTotal).toBe("7000000");
    expect(j.treasury.fund).toEqual({ total: "100", overseeing: "50", maintenance: "50" });
    expect(j.indexer).toEqual({ lastSyncedBlock: "990", head: "1000", lag: 10, error: null });
    expect(j.protocol.certifiedCount).toBe(2);
  });

  // Regression (dress rehearsal on a warped Celo fork): "time left" was host
  // wall-clock time, so a request the chain already considered executable
  // showed hours left. The RecoveryModule compares block.timestamp.
  it("measures time left in chain time (head block), not the host clock", async () => {
    const { app } = setup({ chain: { headTime: async () => NOW + 4 * 3600 } });
    const t = await token(app, maintainer);
    const j = (await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: `Bearer ${t}` } })).json();
    expect(j.generatedAt).toBe(NOW + 4 * 3600);
    const m1 = j.recoveries.find((x: { account: string }) => x.account === M1);
    expect(m1).toMatchObject({ status: "pending", secondsLeft: 6 * 3600 }); // readyAt NOW+10h
  });

  it("falls back to the host clock when the head block cannot be read", async () => {
    const { app } = setup({ chain: { headTime: async () => { throw new Error("rpc down"); } } });
    const t = await token(app, maintainer);
    const j = (await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: `Bearer ${t}` } })).json();
    expect(j.generatedAt).toBe(NOW);
    expect(j.recoveries.find((x: { account: string }) => x.account === M1).secondsLeft).toBe(10 * 3600);
  });

  it("one failing chain read does not blank the rest", async () => {
    const { app } = setup({ chain: { paymasterInfo: async () => { throw new Error("boom"); } } });
    const t = await token(app, maintainer);
    const j = (await app.inject({ method: "GET", url: "/admin/ops", headers: { authorization: `Bearer ${t}` } })).json();
    expect(j.paymaster.deposit).toBeNull();
    expect(j.paymaster.error).toContain("boom");
    expect(j.paymaster.daysLeft).toBeNull();
    expect(j.wallets[0].balance).toBe((7n * E18).toString());
  });
});
