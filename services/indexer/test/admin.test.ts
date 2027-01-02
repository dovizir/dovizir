// Maintainer console: profile writes need the on-chain maintainer's signature;
// shop marks need the member's own sarraf's signature.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildSarrafProfileUpdateTypedData, buildShopMarkTypedData } from "@dovizir/sdk";
import { openDb, upsertEvents } from "../src/db.js";
import { registerAdminRoutes } from "../src/admin-routes.js";
import { initMembersSchema, registerMembersRoutes } from "../src/members.js";
import { loadProfiles, loadProfileStore } from "../src/profiles.js";

const CHAIN = 31337;
const NOW = 1_800_000_000;
const maintainer = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const other = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const GUARD = "0x3333333333333333333333333333333333333333";
const MEMBER = "0x2222222222222222222222222222222222222222";
const chain = { verifyTypedData: (x: any) => verifyTypedData(x) }; // eslint-disable-line @typescript-eslint/no-explicit-any
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("rest-of-a-png")]);

function admin(maint: () => Promise<string | null> = async () => maintainer.address, reading: string | null = null) {
  const db = openDb(":memory:");
  const profilesPath = join(mkdtempSync(join(tmpdir(), "admin-")), "sarraf-profiles.json");
  const app = Fastify();
  const clock = { t: NOW };
  registerAdminRoutes(app, { db, chainId: CHAIN, chain, maintainer: maint, guard: GUARD, profilesPath, now: () => clock.t, reader: () => reading });
  return { app, db, profilesPath, clock };
}

async function update(
  signer: PrivateKeyAccount,
  u: Partial<{ name: string; logo: string; listed: boolean; issuedAt: number }> = {},
) {
  const m = { sarraf: sarraf.address, name: "Sarrafi Golestan", logo: "", listed: true, issuedAt: NOW, ...u };
  const signature = await signer.signTypedData(
    buildSarrafProfileUpdateTypedData({ ...m, issuedAt: BigInt(m.issuedAt) }, CHAIN, GUARD) as never,
  );
  return { update: m, signature };
}

describe("POST /admin/sarraf-profile", () => {
  it("the maintainer sets name + listing; the file is written", async () => {
    const { app, profilesPath } = admin(undefined, maintainer.address.toLowerCase());
    const r = await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: await update(maintainer) });
    expect(r.statusCode).toBe(201);
    expect(loadProfiles(profilesPath)[sarraf.address.toLowerCase()]).toEqual({ name: "Sarrafi Golestan" });
    const list = await app.inject({ method: "GET", url: "/admin/sarrafs" });
    expect(list.json().sarrafs[0].profile).toMatchObject({ name: "Sarrafi Golestan", listed: true });
  });

  it("strangers are not shown a sarraf that is not certified", async () => {
    for (const who of [null, sarraf.address.toLowerCase(), other.address.toLowerCase()]) {
      const { app } = admin(undefined, who);
      await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: await update(maintainer) });
      expect((await app.inject({ url: "/admin/sarrafs" })).json(), String(who)).toEqual({ all: false, sarrafs: [] });
    }
  });

  it("the maintainer's list: each sarraf's figures; those that never had 1 USDT are counted, unless something is known of them", async () => {
    const { app, db } = admin(undefined, maintainer.address.toLowerCase());
    let n = 0;
    const put = (contract: "reservePool" | "sarrafRegistry" | "memberRegistry", event: string, args: Record<string, string>) =>
      upsertEvents(db, [{ contract, event, args, blockNumber: ++n, blockTime: NOW - 100, logIndex: 0, txHash: `0x${n}` }]);
    const [big, gone, tiny, approved] = [1, 4, 5, 6].map((i) => `0x${String(i).repeat(40)}`);
    put("reservePool", "Deposited", { sarraf: big, amount: "5000000000" });
    put("reservePool", "Redeemed", { sarraf: big, holder: MEMBER, amount: "1000000", fee: "2000" });
    put("memberRegistry", "MemberAdded", { sarraf: big, member: MEMBER });
    put("reservePool", "Deposited", { sarraf: gone, amount: "1000000" });
    put("reservePool", "Redeemed", { sarraf: gone, holder: gone, amount: "1000000", fee: "0" });
    for (const s of [tiny, sarraf.address, approved]) put("reservePool", "Deposited", { sarraf: s, amount: "2" });
    put("sarrafRegistry", "BusinessApproved", { sarraf: approved, at: String(NOW - 100) });
    await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: await update(maintainer) });
    const r = (await app.inject({ url: "/admin/sarrafs" })).json();
    expect(r.small).toBe(1);
    expect(r.sarrafs.map((s: { sarraf: string }) => s.sarraf)).toEqual([big, gone, sarraf.address.toLowerCase(), approved]);
    expect(r.sarrafs[0]).toEqual({ sarraf: big, certifiedOnChain: false, supply: "4999000000", memberCount: 1, feesGenerated: "2000", profile: null });
    expect(r.sarrafs[3].business).toEqual({ approvedAt: NOW - 100 });
  });

  it("anyone else's signature is refused (incl. the sarraf itself)", async () => {
    const { app } = admin();
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: await update(sarraf) })).statusCode).toBe(401);
  });

  it("a maintainer signature for another deployment (guard) does not verify here", async () => {
    const { app } = admin();
    const m = { sarraf: sarraf.address, name: "X", logo: "", listed: true, issuedAt: BigInt(NOW) };
    const signature = await maintainer.signTypedData(
      buildSarrafProfileUpdateTypedData(m, CHAIN, "0x4444444444444444444444444444444444444444") as never,
    );
    const r = await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: { update: { ...m, issuedAt: NOW }, signature } });
    expect(r.statusCode).toBe(401);
  });

  it("maintainer unknown (chain down) → 503, never open", async () => {
    const { app } = admin(async () => { throw new Error("rpc down"); });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: await update(maintainer) })).statusCode).toBe(503);
  });

  it("stale, replayed and rolled-back updates are refused", async () => {
    const { app, clock } = admin();
    const first = await update(maintainer, { name: "New" });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: first })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: first })).statusCode).toBe(409);
    const older = await update(maintainer, { name: "Old", issuedAt: NOW - 10 });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: older })).statusCode).toBe(409);
    clock.t = NOW + 3600;
    const late = await update(maintainer, { issuedAt: NOW + 1 });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: late })).statusCode).toBe(401);
  });

  it("unlisting withdraws the served branding but keeps the record", async () => {
    const { app, profilesPath } = admin();
    await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: await update(maintainer) });
    const off = await update(maintainer, { listed: false, issuedAt: NOW + 1 });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: off })).statusCode).toBe(201);
    expect(loadProfiles(profilesPath)[sarraf.address.toLowerCase()]).toBeUndefined();
    expect(loadProfileStore(profilesPath)[sarraf.address.toLowerCase()]).toMatchObject({ listed: false });
  });

  it("logo upload: the signed hash must match the bytes; served back with nosniff", async () => {
    const { app, profilesPath } = admin();
    const hash = createHash("sha256").update(PNG).digest("hex");
    const body = { ...(await update(maintainer, { logo: `sha256:${hash}` })), logoUpload: { mime: "image/png", dataBase64: PNG.toString("base64") } };
    const r = await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: body });
    expect(r.statusCode).toBe(201);
    const logo = loadProfiles(profilesPath)[sarraf.address.toLowerCase()].logo!;
    expect(logo).toBe(`/sarraf-logos/${hash}.png`);
    const img = await app.inject({ method: "GET", url: logo });
    expect(img.statusCode).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    expect(readFileSync(join(profilesPath, "..", "sarraf-logos", `${hash}.png`)).equals(PNG)).toBe(true);

    // A later update can keep the uploaded logo by its hash, without re-uploading.
    const keep = await update(maintainer, { logo: `sha256:${hash}`, name: "Renamed", issuedAt: NOW + 1 });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: keep })).statusCode).toBe(201);
    expect(loadProfiles(profilesPath)[sarraf.address.toLowerCase()]).toEqual({ name: "Renamed", logo });
    const unknown = await update(maintainer, { logo: `sha256:${"0".repeat(64)}`, issuedAt: NOW + 2 });
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: unknown })).statusCode).toBe(400);

    const swapped = { ...body, update: body.update, logoUpload: { mime: "image/png", dataBase64: Buffer.concat([PNG, Buffer.from("x")]).toString("base64") } };
    expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: swapped })).statusCode).toBe(400);
  });

  it("refuses SVG, mislabelled bytes, javascript: URLs and bidi tricks", async () => {
    const { app } = admin();
    const svg = Buffer.from("<svg onload=alert(1)>");
    const h = createHash("sha256").update(svg).digest("hex");
    const bad = [
      { ...(await update(maintainer, { logo: `sha256:${h}` })), logoUpload: { mime: "image/svg+xml", dataBase64: svg.toString("base64") } },
      { ...(await update(maintainer, { logo: `sha256:${h}` })), logoUpload: { mime: "image/png", dataBase64: svg.toString("base64") } },
      await update(maintainer, { logo: "javascript:alert(1)" }),
      await update(maintainer, { logo: "http://plain.example/logo.png" }),
      await update(maintainer, { name: "Golestan‮evil" }),
    ];
    for (const p of bad) expect((await app.inject({ method: "POST", url: "/admin/sarraf-profile", payload: p })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/sarraf-logos/..%2Fsarraf-profiles.json" })).statusCode).toBe(404);
  });
});

describe("shop marks", () => {
  function members(home: string | null = sarraf.address, level = () => 2) {
    const db = openDb(":memory:");
    initMembersSchema(db);
    const app = Fastify();
    registerMembersRoutes(app, { db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, sarrafOf: async () => home, kycLevelOf: async () => level(),
      reader: (req) => (req.headers["x-who"] as string | undefined)?.toLowerCase() ?? null,
      maintainer: async () => maintainer.address });
    return app;
  }
  const mark = async (signer: PrivateKeyAccount, shop = true, issuedAt = NOW, as = sarraf.address) => {
    const m = { sarraf: as, member: MEMBER as `0x${string}`, shop, issuedAt: BigInt(issuedAt) };
    const signature = await signer.signTypedData(buildShopMarkTypedData(m, CHAIN, GUARD) as never);
    return { mark: { ...m, issuedAt }, signature };
  };

  it("the member's own desk marks it; only the member, that desk and the maintainer read it", async () => {
    const app = members();
    expect((await app.inject({ method: "POST", url: "/members/shop", payload: await mark(sarraf) })).statusCode).toBe(201);
    const url = `/members/${MEMBER}/shop`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers: { "x-who": other.address } })).statusCode).toBe(403);
    const r = await app.inject({ method: "GET", url, headers: { "x-who": sarraf.address } });
    expect(r.json()).toEqual({ member: MEMBER, shop: true, sarraf: sarraf.address.toLowerCase() });
  });

  it("another desk cannot mark it; a forged signature is refused", async () => {
    const app = members();
    expect((await app.inject({ method: "POST", url: "/members/shop", payload: await mark(other, true, NOW, other.address) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/members/shop", payload: await mark(other) })).statusCode).toBe(401);
  });

  it("a shop needs KYC level 2: no mark below it, and the mark stops counting when the level drops", async () => {
    let level = 1;
    const app = members(sarraf.address, () => level);
    const send = async (shop: boolean, at: number) => app.inject({ method: "POST", url: "/members/shop", payload: await mark(sarraf, shop, at) });
    expect((await send(true, NOW)).statusCode).toBe(403);
    expect((await send(false, NOW)).statusCode).toBe(201); // clearing needs no level
    level = 2;
    expect((await send(true, NOW + 1)).statusCode).toBe(201);
    const shop = async () => (await app.inject({ method: "GET", url: `/members/${MEMBER}/shop`, headers: { "x-who": MEMBER } })).json().shop;
    expect(await shop()).toBe(true);
    level = 1;
    expect(await shop()).toBe(false);
  });

  it("replays and stale marks are refused; unknown membership fails closed", async () => {
    const app = members();
    const p = await mark(sarraf);
    await app.inject({ method: "POST", url: "/members/shop", payload: p });
    expect((await app.inject({ method: "POST", url: "/members/shop", payload: p })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/members/shop", payload: await mark(sarraf, false, NOW - 3600) })).statusCode).toBe(401);
    const unknown = members(null);
    expect((await unknown.inject({ method: "POST", url: "/members/shop", payload: await mark(sarraf) })).statusCode).toBe(403);
  });
});
