/**
 * The directory: handles, pay tokens and phone/email, all off chain.
 *  - identifiers are stored as KEYED hashes; nothing readable at rest
 *  - handles are unique, one per account, retired forever on release/revoke
 *  - claims are signed by the wallet; resolution needs a signed-in member or
 *    sarraf, is rate-limited per account and IP, and misses count
 *  - only certified sarrafs register contacts; never-certified ones and their
 *    members look up and claim within small limits
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildHandleActionTypedData, isReservedHandle, sarrafSlug, type HandleActionName } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { registerDirectoryRoutes } from "../src/directory-routes.js";
import {
  accountOfContact,
  accountOfHandle,
  claimHandle,
  retireHandle,
  createPayToken,
  HANDLE_CLAIMS,
  initDirectorySchema,
  LOOKUP_LIMITS,
  NEWCOMER_LOOKUPS,
  normalizeIdentifier,
  registerContact,
  REGISTRATIONS,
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
const key = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const otherSarraf = key(101); // certified too
const newSarraf = key(102); // has members, never certified
const maintainer = key(103);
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
  const certified = new Set([lc(sarraf.address), lc(otherSarraf.address)]);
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
    isSarraf: (a) => certified.has(lc(a)) || [...members.values()].includes(lc(a)),
    isCertified: (a) => certified.has(lc(a)),
    everCertified: (a) => certified.has(lc(a)),
    maintainer: async () => maintainer.address,
    sarrafs: () => [sarraf.address],
    sarrafName: () => "Golestan",
    pepper: o.pepper ?? SECRET,
    adminToken: "admintoken",
  });
  /** A member of the sarraf that has never been certified. */
  const newcomer = (n: number) => {
    const who = key(1000 + n);
    members.set(lc(who.address), lc(newSarraf.address));
    return who;
  };
  return { app, db: d, members, certified, clock, newcomer };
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
const register = async (s: ReturnType<typeof setup>, who: PrivateKeyAccount | "operator", wallet: string, identifier = "+989123456789") =>
  (
    await s.app.inject({
      method: "POST",
      url: "/directory/register",
      headers: who === "operator" ? { "x-directory-admin": "admintoken" } : as(who),
      payload: { identifier, wallet },
    })
  ).statusCode;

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
    expect((await resolve(s, "00989123456789", sarraf)).json().account).toBe(lc(ali.address));
  });

  it("only a certified sarraf registers its members' contacts", async () => {
    const s = setup();
    const sara = s.newcomer(1);
    expect(await register(s, newSarraf, sara.address)).toBe(403);
    expect(await register(s, newSarraf, sara.address, "sara@example.com")).toBe(403);
    expect((await resolve(s, "+989123456789")).statusCode).toBe(404);
    s.certified.add(lc(newSarraf.address));
    expect(await register(s, newSarraf, sara.address)).toBe(201);
    s.certified.delete(lc(newSarraf.address));
    expect(await register(s, newSarraf, sara.address, "sara@example.com")).toBe(403);
  });

  it("a contact stays with another sarraf's member; it follows one's own, and one who has no sarraf", async () => {
    const s = setup();
    const payee = async () => accountOfContact(s.db, SECRET, "+989123456789");
    s.members.set(lc(stranger.address), lc(otherSarraf.address));
    const sara = s.newcomer(1);
    expect(await register(s, sarraf, ali.address)).toBe(201);
    expect(await register(s, newSarraf, sara.address)).toBe(403);
    expect(await register(s, otherSarraf, stranger.address)).toBe(409);
    expect(await payee()).toBe(lc(ali.address));
    // The same person on a new account, at the same sarraf.
    expect(await register(s, sarraf, bob.address)).toBe(201);
    expect(await payee()).toBe(lc(bob.address));
    // Bob leaves and joins the other sarraf with another account.
    s.members.delete(lc(bob.address));
    expect(await register(s, otherSarraf, stranger.address)).toBe(201);
    expect(await payee()).toBe(lc(stranger.address));
    // The operator settles who owns a number.
    expect(await register(s, "operator", ali.address)).toBe(201);
    expect(await payee()).toBe(lc(ali.address));
  });

  it("a sarraf's own contact stays with it, and an entry that changed meanwhile is not overwritten", async () => {
    const s = setup();
    s.members.set(lc(stranger.address), lc(otherSarraf.address));
    registerContact(s.db, SECRET, "desk@example.com", sarraf.address);
    expect(await register(s, otherSarraf, stranger.address, "desk@example.com")).toBe(409);
    expect(await register(s, sarraf, ali.address, "desk@example.com")).toBe(201);
    // Two at once for a free number: one wins, the other is told.
    const both = await Promise.all([register(s, sarraf, ali.address), register(s, otherSarraf, stranger.address)]);
    expect(both.sort()).toEqual([201, 409]);
  });

  it("registration is rate limited per sarraf, refusals included, before it says whose a number is", async () => {
    const s = setup();
    const carol = key(104);
    s.members.set(lc(carol.address), lc(otherSarraf.address));
    const num = (i: number) => `+98912${1_000_000 + i}`;
    const { minute, day } = REGISTRATIONS;
    registerContact(s.db, SECRET, num(0), carol.address);
    registerContact(s.db, SECRET, num(minute), carol.address);
    const codes: number[] = [];
    for (let i = 0; i < minute + 2; i++) codes.push(await register(s, sarraf, ali.address, num(i)));
    // Past the limit a taken number and a free one look the same, and nothing is stored.
    expect(codes).toEqual([409, ...Array(minute - 1).fill(201), 429, 429]);
    expect(accountOfContact(s.db, SECRET, num(minute + 1))).toBeNull();
    // Another sarraf and the operator are not held up.
    expect(await register(s, otherSarraf, carol.address, num(minute + 1))).toBe(201);
    expect(await register(s, "operator", carol.address, num(minute + 2))).toBe(201);

    let more = 0;
    for (let i = 0; i < day; i++) {
      s.clock.t += 61;
      if ((await register(s, sarraf, ali.address, num(100 + i))) === 201) more++;
    }
    expect(more).toBe(day - minute);
    s.clock.t += 86_400;
    expect(await register(s, sarraf, ali.address, num(999))).toBe(201);
  });
});

describe("handles", () => {
  it("a member claims one with the wallet's signature, and pays resolve it", async () => {
    const s = setup();
    const { res, payload } = await handleAction(s, ali, ali.address, "ali-shop");
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ handle: "ali-shop" });
    const hit = await resolve(s, "@ALI-shop");
    expect(hit.json()).toEqual({
      ref: expect.stringMatching(/^[0-9a-f]{32}$/),
      code: expect.stringMatching(/^\d{6}$/),
      handle: "ali-shop",
      sarraf: { slug: sarrafSlug(sarraf.address), name: "Golestan" },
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

  it("the maintainer may revoke any, also of somebody without a sarraf, and is told whose it is", async () => {
    const s = setup();
    const sara = s.newcomer(1);
    const whose = (who?: PrivateKeyAccount, h = "bank-melli") =>
      s.app.inject({ url: `/directory/handle/${h}`, ...(who ? { headers: as(who) } : {}) });
    await handleAction(s, sara, sara.address, "bank-melli");
    expect((await handleAction(s, otherSarraf, sara.address, "bank-melli", "revoke")).res.statusCode).toBe(403);
    s.members.delete(lc(sara.address));
    expect((await whose()).statusCode).toBe(401);
    for (const who of [ali, sarraf, newSarraf]) expect((await whose(who)).statusCode).toBe(403);
    expect((await whose(maintainer, "@Bank-Melli")).json()).toEqual({ handle: "bank-melli", account: lc(sara.address) });
    expect((await handleAction(s, maintainer, sara.address, "bank-melli", "revoke")).res.statusCode).toBe(200);
    expect((await whose(maintainer)).statusCode).toBe(404);
    expect(accountOfHandle(s.db, "bank-melli")).toBeNull();
    // Only revoke: the maintainer claims and releases for nobody.
    await handleAction(s, ali, ali.address, "ali-shop");
    expect((await handleAction(s, maintainer, ali.address, "ali-shop", "release")).res.statusCode).toBe(403);
    expect((await handleAction(s, maintainer, bob.address, "bob-shop")).res.statusCode).toBe(403);
  });

  it("names that read as Dovizir or its staff are reserved, in four languages", async () => {
    const s = setup();
    const { res } = await handleAction(s, ali, ali.address, "dovizir-support");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "reserved" });
    const reserved = `dovizir dovizir24 my-dovizir thedovizirteam dov-izir d0v1zir dovizlr clovizir dowizir doveezir dofizir davizir
      support supp0rt support24 customer-support sup-port helpdesk admin adm1n 2admin admin-ali superadmin administrator official
      maintainer maintainers moderator security
      poshtiban poshtibani pushtibani modir modir24 modir-shop modiriat negahdarande rasmi sarraf-rasmi
      almushrif al-daam aldaam da3m mudir al-mudir musaada idara
      destek destek-hatti canlidestek yonetici yonetim bakimci yetkili resmi`.split(/\s+/);
    expect(reserved.filter((h) => !isReservedHandle(h))).toEqual([]);
    const free = `ali-shop ali-2 bank-melli corner-shop doviz dovizci doviz-iran badminton modiri mehran-modiri farrokh-negahdar
      said-afsar admiral dam-pezeshk daryoush resimci rasoul vizir golestan-exchange maryam1380`.split(/\s+/);
    expect(free.filter(isReservedHandle)).toEqual([]);
  });

  it("an account chooses a new handle three times a year", async () => {
    const s = setup();
    const claim = (h: string) => handleAction(s, ali, ali.address, h);
    for (let i = 0; i < HANDLE_CLAIMS.accountYear; i++) {
      expect((await claim(`shop-${i}`)).res.statusCode).toBe(201);
      expect((await handleAction(s, ali, ali.address, `shop-${i}`, "release")).res.statusCode).toBe(200);
    }
    const { res } = await claim("shop-next");
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: "too-many" });
    expect((await handleAction(s, bob, bob.address, "shop-next")).res.statusCode).toBe(201); // not used up by the refusal
    s.clock.t += 366 * 86_400;
    expect((await claim("shop-later")).res.statusCode).toBe(201);
  });

  it("the members of a never-certified sarraf claim a few a day together; all such sarrafs share a limit", async () => {
    const s = setup();
    const { sarraf: each, all } = HANDLE_CLAIMS.newcomers;
    for (let i = 0; i < each.day; i++) {
      const who = s.newcomer(i);
      expect((await handleAction(s, who, who.address, `shop-${i}`)).res.statusCode).toBe(201);
    }
    const late = s.newcomer(each.day);
    const { res } = await handleAction(s, late, late.address, "late-shop");
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: "too-many-today" });
    expect((await handleAction(s, ali, ali.address, "ali-shop")).res.statusCode).toBe(201); // a certified sarraf's member
    s.clock.t += 86_401;
    expect((await handleAction(s, late, late.address, "late-shop")).res.statusCode).toBe(201);

    const d = db();
    let ok = 0;
    for (let i = 0; i < all.day + 50; i++) if (claimHandle(d, `0x${i}`, `name-${i}`, NOW, `0xsarraf${i % 50}`) === "ok") ok++;
    expect(ok).toBe(all.day);
    expect(claimHandle(d, ali.address, "ali-shop", NOW)).toBe("ok");
    // A name that is taken spends nothing.
    const d2 = db();
    claimHandle(d2, ali.address, "ali-shop", NOW);
    for (let i = 0; i < each.day + 5; i++) expect(claimHandle(d2, `0x${i}`, "ali-shop", NOW, "0xs")).toBe("unavailable");
    expect(claimHandle(d2, "0xa", "other", NOW, "0xs")).toBe("ok");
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
    expect((await resolve(s, t.token)).statusCode).toBe(200);
    expect((await resolve(s, t.token, sarraf)).json().account).toBe(lc(ali.address)); // its own customer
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

  it("gives members of a never-certified sarraf far fewer, each and together", async () => {
    const s = setup();
    /** Lookups `who` gets today, a little apart, out of `tries`. */
    const spend = async (who: PrivateKeyAccount, tries: number, q = (i: number) => `@nobody-${i}`) => {
      let n = 0;
      for (let i = 0; i < tries; i++) {
        s.clock.t += 7;
        if ((await resolve(s, q(i), who)).statusCode !== 429) n++;
      }
      return n;
    };
    const { member, sarraf: together } = NEWCOMER_LOOKUPS;
    expect(await spend(s.newcomer(0), member.day + 5)).toBe(member.day);
    let rest = 0;
    for (let i = 1; i <= Math.ceil(together.day / member.day); i++) rest += await spend(s.newcomer(i), member.day);
    expect(rest).toBe(together.day - member.day);
    expect((await resolve(s, "@nobody", newSarraf)).statusCode).toBe(429); // the desk shares it
    // What its owner shows (a token, a desk's code) is not guessed and still works.
    const { token } = createPayToken(s.db, stranger.address, s.clock.t);
    expect((await resolve(s, token, newSarraf)).statusCode).toBe(200);
    expect((await resolve(s, sarrafSlug(sarraf.address), s.newcomer(0))).statusCode).toBe(200);
    // A certified sarraf's members, and the maintainer, are not held to it.
    expect(await spend(bob, member.day + 5)).toBe(member.day + 5);
    expect(await spend(maintainer, member.day + 5)).toBe(member.day + 5);
  });

  it("counts phone numbers and emails for all never-certified sarrafs together", () => {
    const d = db();
    const ask = (i: number, contact: boolean) => spendLookup(d, `0x${i}`, `ip${i}`, NOW, { sarraf: `0xs${i % 500}`, contact });
    let ok = 0;
    for (let i = 0; i < NEWCOMER_LOOKUPS.contacts.day + 100; i++) if (ask(i, true)) ok++;
    expect(ok).toBe(NEWCOMER_LOOKUPS.contacts.day);
    expect(ask(99_999, false)).toBe(true); // handles still resolve
    expect(spendLookup(d, "0xa", "ip", NOW)).toBe(true);
  });
});

describe("slug", () => {
  it("an invite slug resolves to its sarraf; anything else is 404", async () => {
    const s = setup();
    const hit = await s.app.inject({ url: `/sarraf-slug/${sarrafSlug(sarraf.address)}` });
    expect(hit.json()).toEqual({ address: lc(sarraf.address), name: "Golestan" });
    expect((await s.app.inject({ url: `/sarraf-slug/${sarrafSlug(ali.address)}` })).statusCode).toBe(404);
  });

  it("without a pepper handles still work; contacts are off", async () => {
    const s = setup({ pepper: "" });
    expect((await handleAction(s, ali, ali.address, "ali-shop")).res.json()).toEqual({ handle: "ali-shop" });
    expect((await resolve(s, "+989123456789")).statusCode).toBe(404);
  });
});
