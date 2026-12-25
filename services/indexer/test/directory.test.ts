/**
 * The directory: handles, pay tokens and phone/email, all off chain.
 *  - identifiers are stored as KEYED hashes; nothing readable at rest
 *  - handles are unique, one per account, retired forever on release/revoke
 *  - claims are signed by the wallet; resolution needs a signed-in member or
 *    sarraf, is rate-limited per account and IP, and misses count
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildHandleActionTypedData, sarrafSlug, type HandleActionName } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { registerDirectoryRoutes } from "../src/directory-routes.js";
import {
  accountOfContact,
  accountOfHandle,
  checkCode,
  claimHandle,
  retireHandle,
  createPayToken,
  initDirectorySchema,
  LOOKUP_LIMITS,
  normalizeIdentifier,
  registerContact,
  spendLookup,
} from "../src/directory.js";

const SECRET = "test-pepper-never-in-git";
const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const ZERO = "0x0000000000000000000000000000000000000000";
const NOW = 1_800_000_000;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const ali = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const bob = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const stranger = privateKeyToAccount("0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a");
const lc = (a: string) => a.toLowerCase();

function db() {
  const d = openDb(":memory:");
  initDirectorySchema(d);
  return d;
}

function setup(o: { pepper?: string } = {}) {
  const d = db();
  const members = new Map([
    [lc(ali.address), lc(sarraf.address)],
    [lc(bob.address), lc(sarraf.address)],
  ]);
  const clock = { t: NOW };
  const app = Fastify();
  registerDirectoryRoutes(app, {
    db: d,
    chainId: CHAIN,
    guard: GUARD,
    chain: { verifyTypedData: (x: any) => verifyTypedData(x) }, // eslint-disable-line @typescript-eslint/no-explicit-any
    now: () => clock.t,
    // Stand-in for the read session: "Bearer <address>".
    reader: (req) => (req.headers.authorization as string | undefined)?.slice(7).toLowerCase() ?? null,
    sarrafOf: async (a) => members.get(lc(a)) ?? ZERO,
    isSarraf: (a) => lc(a) === lc(sarraf.address),
    maintainer: async () => null,
    sarrafs: () => [sarraf.address],
    sarrafName: () => "Golestan",
    pepper: o.pepper ?? SECRET,
    adminToken: "admintoken",
  });
  return { app, db: d, members, clock };
}

const as = (a: PrivateKeyAccount) => ({ authorization: `Bearer ${a.address}` });

async function handleAction(
  s: ReturnType<typeof setup>,
  signer: PrivateKeyAccount,
  account: string,
  handle: string,
  action: HandleActionName = "claim",
  issuedAt = s.clock.t,
) {
  const msg = { signer: signer.address, account: account as `0x${string}`, handle, action, issuedAt: BigInt(issuedAt) };
  const signature = await signer.signTypedData(buildHandleActionTypedData(msg, CHAIN, GUARD) as never);
  const payload = { action: { ...msg, issuedAt: String(issuedAt) }, signature };
  return { payload, res: await s.app.inject({ method: "POST", url: "/directory/handle", payload }) };
}
const resolve = (s: ReturnType<typeof setup>, q: string, who: PrivateKeyAccount = bob) =>
  s.app.inject({ method: "POST", url: "/directory/resolve", headers: as(who), payload: { q } });

describe("normalizeIdentifier", () => {
  it("emails lowercased; the same number written differently is one contact", () => {
    expect(normalizeIdentifier("  Ali@Example.COM ")).toBe("ali@example.com");
    expect(normalizeIdentifier("+98 912 345-6789")).toBe("+989123456789");
    expect(normalizeIdentifier("0098 (912) 345 6789")).toBe("+989123456789");
  });
});

describe("contacts at rest", () => {
  it("only a keyed hash is stored; a wrong pepper resolves nothing", () => {
    const d = db();
    registerContact(d, SECRET, "+989123456789", ali.address);
    registerContact(d, SECRET, "ali@example.com", bob.address);
    const dump = JSON.stringify(d.prepare("SELECT * FROM directory").all());
    expect(dump).not.toContain("989123456789");
    expect(dump).not.toContain("ali@example.com");
    expect(accountOfContact(d, SECRET, "+98 912 345 6789")).toBe(lc(ali.address));
    expect(accountOfContact(d, "other-pepper", "+989123456789")).toBeNull();
  });

  it("re-registering moves the identifier (device change)", () => {
    const d = db();
    registerContact(d, SECRET, "ali@example.com", ali.address);
    registerContact(d, SECRET, "ali@example.com", bob.address);
    expect(accountOfContact(d, SECRET, "ali@example.com")).toBe(lc(bob.address));
  });

  it("registration: the member's own sarraf or the operator, never anyone else", async () => {
    const s = setup();
    const reg = (headers: Record<string, string>) =>
      s.app.inject({ method: "POST", url: "/directory/register", headers, payload: { identifier: "+989123456789", wallet: ali.address } });
    expect((await reg({})).statusCode).toBe(401);
    expect((await reg(as(bob))).statusCode).toBe(403);
    expect((await reg(as(sarraf))).statusCode).toBe(201);
    expect((await reg({ "x-directory-admin": "admintoken" })).statusCode).toBe(201);
    expect((await resolve(s, "00989123456789")).json().account).toBe(lc(ali.address));
  });
});

describe("handles", () => {
  it("a member claims one with the wallet's signature, and pays resolve it", async () => {
    const s = setup();
    const { res, payload } = await handleAction(s, ali, ali.address, "ali-shop");
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ handle: "ali-shop", code: checkCode(SECRET, ali.address) });
    const hit = await resolve(s, "@ALI-shop");
    expect(hit.json()).toEqual({
      account: lc(ali.address),
      handle: "ali-shop",
      sarraf: { slug: sarrafSlug(sarraf.address), name: "Golestan" },
      code: checkCode(SECRET, ali.address),
    });
    // the signature is single-use
    const replay = await s.app.inject({ method: "POST", url: "/directory/handle", payload });
    expect(replay.statusCode).toBe(409);
    expect((await s.app.inject({ url: "/directory/me", headers: as(ali) })).json().handle).toBe("ali-shop");
  });

  it("refuses another signer, a stale signature, a non-member, a bad or taken handle, a second one", async () => {
    const s = setup();
    expect((await handleAction(s, bob, ali.address, "ali-shop")).res.statusCode).toBe(403);
    expect((await handleAction(s, ali, ali.address, "ali-shop", "claim", NOW - 3600)).res.statusCode).toBe(401);
    expect((await handleAction(s, stranger, stranger.address, "evil")).res.statusCode).toBe(403);
    for (const bad of ["ab", "-ab", "a--b", "Ab c", "0x" + "1".repeat(31)])
      expect((await handleAction(s, ali, ali.address, bad)).res.statusCode, bad).toBe(400);
    expect((await handleAction(s, ali, ali.address, "ali-shop")).res.statusCode).toBe(201);
    expect((await handleAction(s, bob, bob.address, "ali-shop")).res.json()).toMatchObject({ error: "unavailable" });
    expect((await handleAction(s, ali, ali.address, "second")).res.json()).toMatchObject({ error: "has-handle", handle: "ali-shop" });
  });

  it("released or revoked handles are retired forever", async () => {
    const s = setup();
    await handleAction(s, ali, ali.address, "ali-shop");
    expect((await handleAction(s, ali, ali.address, "ali-shop", "release")).res.statusCode).toBe(200);
    expect((await resolve(s, "@ali-shop")).statusCode).toBe(404);
    s.clock.t += 1;
    expect((await handleAction(s, ali, ali.address, "ali-shop")).res.statusCode).toBe(409);
    expect((await handleAction(s, bob, bob.address, "ali-shop")).res.statusCode).toBe(409);
  });

  it("the member's sarraf may revoke it; nobody else may", async () => {
    const s = setup();
    await handleAction(s, ali, ali.address, "bank-melli");
    expect((await handleAction(s, bob, ali.address, "bank-melli", "revoke")).res.statusCode).toBe(403);
    expect((await handleAction(s, sarraf, ali.address, "bank-melli", "revoke")).res.statusCode).toBe(200);
    expect((await resolve(s, "@bank-melli")).statusCode).toBe(404);
  });

  it("someone who left their sarraf stops taking payments, and resumes on rejoining", async () => {
    const s = setup();
    await handleAction(s, ali, ali.address, "ali-shop");
    s.members.delete(lc(ali.address));
    expect((await resolve(s, "@ali-shop")).statusCode).toBe(404);
    expect((await s.app.inject({ url: "/directory/me", headers: as(ali) })).json().handle).toBe("ali-shop");
    s.members.set(lc(ali.address), lc(sarraf.address));
    expect((await resolve(s, "@ali-shop")).statusCode).toBe(200);
  });
});

describe("backup and restore", () => {
  it("an online backup carries handles, retirements included (they exist nowhere else)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dvz-handles-"));
    const live = openDb(join(dir, "live.db"));
    initDirectorySchema(live);
    claimHandle(live, ali.address, "ali-shop", NOW);
    retireHandle(live, ali.address, "ali-shop", ali.address, NOW);
    claimHandle(live, ali.address, "ali-2", NOW);
    await live.backup(join(dir, "copy.db"));
    const restored = openDb(join(dir, "copy.db"));
    expect(accountOfHandle(restored, "ali-2")).toBe(lc(ali.address));
    expect(claimHandle(restored, bob.address, "ali-shop", NOW)).toBe("unavailable");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("pay tokens", () => {
  it("an account with no handle is paid through a short-lived opaque token", async () => {
    const s = setup();
    const t = (await s.app.inject({ method: "POST", url: "/directory/token", headers: as(ali) })).json();
    expect(t.token).toMatch(/^~[A-Za-z0-9_-]{22}$/);
    expect(t.token).not.toContain(ali.address.slice(2, 10));
    expect((await resolve(s, t.token)).json().account).toBe(lc(ali.address));
    s.clock.t = t.expiresAt;
    expect((await resolve(s, t.token)).statusCode).toBe(404);
  });

  it("a newcomer's token resolves for a sarraf before approval", async () => {
    const s = setup();
    const { token } = createPayToken(s.db, stranger.address, NOW);
    expect((await resolve(s, token, sarraf)).json()).toMatchObject({ account: lc(stranger.address), sarraf: null });
  });

  it("keeps only a few live tokens per account", () => {
    const d = db();
    for (let i = 0; i < 20; i++) createPayToken(d, ali.address, NOW + i);
    expect((d.prepare("SELECT COUNT(*) AS n FROM pay_tokens").get() as { n: number }).n).toBe(5);
  });
});

describe("who may resolve, and how much", () => {
  it("needs a session of a member or a sarraf", async () => {
    const s = setup();
    await handleAction(s, ali, ali.address, "ali-shop");
    expect((await s.app.inject({ method: "POST", url: "/directory/resolve", payload: { q: "@ali-shop" } })).statusCode).toBe(401);
    expect((await resolve(s, "@ali-shop", stranger)).statusCode).toBe(403);
    expect((await resolve(s, "@ali-shop", sarraf)).statusCode).toBe(200);
    // no public GET resolver is left
    expect((await s.app.inject({ url: "/directory/resolve?id=%2B989123456789" })).statusCode).toBe(404);
  });

  it("a desk's printed code (its slug) resolves, and no member can claim that shape", async () => {
    const s = setup();
    const slug = sarrafSlug(sarraf.address);
    expect((await resolve(s, slug)).json()).toMatchObject({ account: lc(sarraf.address), sarraf: { slug } });
    expect((await handleAction(s, ali, ali.address, slug)).res.statusCode).toBe(400);
  });

  it("is rate limited per account, misses included, and the window rolls", async () => {
    const s = setup();
    for (let i = 0; i < LOOKUP_LIMITS.account.minute; i++)
      expect((await resolve(s, `@nobody-${i}`)).statusCode).toBe(404);
    expect((await resolve(s, "@nobody-x")).statusCode).toBe(429);
    expect((await resolve(s, "@nobody-x", ali)).statusCode).toBe(404); // another account
    s.clock.t += 61;
    expect((await resolve(s, "@nobody-x")).statusCode).toBe(404);
  });

  it("is rate limited per IP across accounts, and per day", () => {
    const d = db();
    let ok = 0;
    for (let i = 0; i < 200; i++) if (spendLookup(d, `0x${i}`, "1.2.3.4", NOW)) ok++;
    expect(ok).toBe(LOOKUP_LIMITS.ip.minute);
    const d2 = db();
    let day = 0;
    for (let i = 0; i < LOOKUP_LIMITS.account.day + 100; i++) if (spendLookup(d2, "0xa", `ip${i}`, NOW + i * 3)) day++;
    expect(day).toBe(LOOKUP_LIMITS.account.day);
  });
});

describe("check code and slug", () => {
  it("six digits, keyed by the pepper, so a code does not give the address away", () => {
    expect(checkCode(SECRET, ali.address)).toMatch(/^\d{6}$/);
    expect(checkCode(SECRET, ali.address)).toBe(checkCode(SECRET, lc(ali.address)));
    expect(checkCode(SECRET, ali.address)).not.toBe(checkCode("other", ali.address));
  });

  it("an invite slug resolves to its sarraf; anything else is 404", async () => {
    const s = setup();
    const hit = await s.app.inject({ url: `/sarraf-slug/${sarrafSlug(sarraf.address)}` });
    expect(hit.json()).toEqual({ address: lc(sarraf.address), name: "Golestan" });
    expect((await s.app.inject({ url: `/sarraf-slug/${sarrafSlug(ali.address)}` })).statusCode).toBe(404);
  });

  it("without a pepper handles still work; contacts and codes are off", async () => {
    const s = setup({ pepper: "" });
    expect((await handleAction(s, ali, ali.address, "ali-shop")).res.json()).toEqual({ handle: "ali-shop", code: null });
    expect((await resolve(s, "+989123456789")).statusCode).toBe(404);
  });
});
