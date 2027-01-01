// A sarraf's business details: only its own fresh signature writes them, four
// readers see them, nothing else does, and each change opens its own check.
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  buildBusinessChangeRequestTypedData,
  buildBusinessDetailsTypedData,
  buildShopMarkTypedData,
  NO_BUSINESS_DETAILS,
  normalizeBusinessDetails,
  plainLine,
  publicHttpsUrl,
  sarrafSlug,
  type BusinessDetails,
} from "@dovizir/sdk";
import { registerAdminRoutes } from "../src/admin-routes.js";
import { businessChanges, businessState, CHANGES_PER_DAY, MAX_ACCOUNTS, POST_RATE, registerBusinessDetails } from "../src/business-details.js";
import { allEvents, openDb, upsertEvents } from "../src/db.js";
import { mountMaintainer } from "../src/maintainer.js";
import { initMaintainerSchema, reconcile } from "../src/maintainer-store.js";
import { registerPrivateReads } from "../src/private-reads.js";
import { redactErrorReplies } from "../src/redact.js";
import { loadDataKey } from "../src/toman-crypto.js";
import type { IndexedEvent } from "../src/types.js";

// Nobody can find two accounts with one short name for a test, so it is faked.
const twin = vi.hoisted(() => ({ of: "" }));
const hashed = vi.hoisted(() => vi.fn());
vi.mock("@dovizir/sdk", async (real) => {
  const sdk = await real<typeof import("@dovizir/sdk")>();
  return { ...sdk, sarrafSlug: (a: string) => (hashed(), sdk.sarrafSlug(a.toLowerCase() === twin.of ? SARRAF : a)) };
});

const CHAIN = 31337;
const NOW = 1_800_000_000;
const DAY = 86_400;
const GUARD = "0x3333333333333333333333333333333333333333";
// Anvil's public dev keys.
const maintainer = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const approver = privateKeyToAccount("0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356");
const other = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba");
const SARRAF = sarraf.address.toLowerCase();
const KEY = loadDataKey({ TOMAN_DATA_KEY: "11".repeat(32) });
const TOKEN = "collector-token-of-thirty-two-characters";

const GIVEN: BusinessDetails = {
  name: "صرافی نمونه", address: "تهران، خیابان فردوسی، پلاک ۱۲", phone: "+982188123456", since: 2016,
  website: "https://sarrafi-nemooneh.com/", telegram: "sarrafi_nemooneh", instagram: "sarrafi.nemooneh",
};
const secrets = Object.values(GIVEN).map(String).filter((s) => s !== "2016");

let n = 0;
const event = (name: string, at: number, args: Record<string, string> = {}, contract: IndexedEvent["contract"] = "sarrafRegistry"): IndexedEvent =>
  ({ contract, event: name, args: { sarraf: SARRAF, ...args }, blockNumber: ++n, blockTime: at, logIndex: 0, txHash: `0x${n.toString(16).padStart(64, "0")}` }) as IndexedEvent;

const reader = (req: { headers: Record<string, unknown> }) => (req.headers["x-who"] as string | undefined)?.toLowerCase() ?? null;
const collector = (req: { headers: Record<string, unknown> }) => req.headers.authorization === `Bearer ${TOKEN}`;

/** With 1 USDT of the sarraf in the pool, unless told otherwise. */
function server(change: Partial<Parameters<typeof registerBusinessDetails>[1]> = {}, deposited = true) {
  const db = openDb(":memory:");
  initMaintainerSchema(db);
  if (deposited) upsertEvents(db, [event("Deposited", NOW - DAY, { amount: "1000000" }, "reservePool")]);
  const app = Fastify();
  redactErrorReplies(app);
  const clock = { t: NOW };
  const deps = {
    db, chainId: CHAIN, guard: GUARD, reader, key: KEY, now: () => clock.t,
    chain: { verifyTypedData: (x: any) => verifyTypedData(x) }, // eslint-disable-line @typescript-eslint/no-explicit-any
    roles: async () => ({ maintainer: maintainer.address, approver: approver.address }),
    collector,
    ...change,
  };
  registerBusinessDetails(app, deps);
  const post = (payload: unknown, url = "/business-details") => app.inject({ method: "POST", url, payload: payload as object });
  const get = (who?: string, headers: Record<string, string> = {}) =>
    app.inject({ url: `/business-details/${sarraf.address}`, headers: { ...(who ? { "x-who": who } : {}), ...headers } });
  const see = async (version: number, who: string | undefined = approver.address) =>
    (await app.inject({ method: "POST", url: "/business-details/seen", headers: who ? { "x-who": who } : {}, payload: { sarraf: sarraf.address, version } })).statusCode;
  return { app, db, clock, deps, post, get, see };
}

async function signed(
  details: Partial<BusinessDetails> = {},
  { action = "set" as "set" | "delete", at = NOW, by = sarraf as PrivateKeyAccount, as = sarraf.address as `0x${string}`, chainId = CHAIN, guard = GUARD as `0x${string}` } = {},
) {
  const update = { ...(action === "set" ? GIVEN : NO_BUSINESS_DETAILS), ...details, sarraf: as, action, issuedAt: at };
  return { update, signature: await by.signTypedData(buildBusinessDetailsTypedData({ ...update, issuedAt: BigInt(at) }, chainId, guard) as never) };
}
async function asks(text: string, version = 1, at = NOW, by: PrivateKeyAccount = approver, as = by.address) {
  const request = { reviewer: as, sarraf: sarraf.address, version, text, issuedAt: at };
  return { request, signature: await by.signTypedData(buildBusinessChangeRequestTypedData({ ...request, issuedAt: BigInt(at) }, CHAIN, GUARD) as never) };
}

afterEach(() => {
  twin.of = "";
  vi.restoreAllMocks();
});

describe("writing", () => {
  it("the sarraf's signature stores them, encrypted", async () => {
    const { db, post, get } = server();
    const r = await post(await signed());
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ details: GIVEN, version: 1, changedAt: NOW, state: "checking", request: null, approvedAt: null, mark: sarrafSlug(SARRAF) });
    expect((await get(sarraf.address)).json()).toEqual(r.json());
    const stored = JSON.stringify(db.prepare("SELECT * FROM business_details").all());
    for (const s of secrets) expect(stored).not.toContain(s);
  });

  it("a replay is refused, also after the details were deleted", async () => {
    const { clock, post, get } = server();
    const first = await signed();
    expect((await post(first)).statusCode).toBe(201);
    expect((await post(first)).statusCode).toBe(409);
    clock.t = NOW + 60;
    const gone = await signed({}, { action: "delete", at: NOW + 60 });
    expect((await post(gone)).statusCode).toBe(200);
    expect((await post(first)).statusCode).toBe(409);
    expect((await post(gone)).statusCode).toBe(409);
    expect((await get(sarraf.address)).json().details).toBeNull();
  });

  it("any altered field fails", async () => {
    const { db, post } = server();
    const ok = await signed();
    const altered: Record<string, unknown> = {
      name: "صرافی دیگر", address: "تهران، خیابان سعدی، پلاک ۳", phone: "+982188000000", since: 2015, website: "https://somebody-else.com/",
      telegram: "somebody_else", instagram: "somebody.else", issuedAt: NOW + 1, sarraf: other.address, action: "delete",
    };
    for (const [k, v] of Object.entries(altered)) {
      const r = await post({ ...ok, update: { ...ok.update, ...(k === "action" ? NO_BUSINESS_DETAILS : {}), [k]: v } });
      expect(r.statusCode, k).toBe(401);
    }
    expect(db.prepare("SELECT COUNT(*) n FROM business_details").get()).toEqual({ n: 0 });
  });

  it("nobody else can sign: the maintainer, another sarraf, another deployment, another purpose, an unreachable chain", async () => {
    const { post } = server();
    for (const body of [
      await signed({}, { by: maintainer }),
      await signed({}, { by: other }),
      await signed({}, { chainId: 42220 }),
      await signed({}, { guard: "0x4444444444444444444444444444444444444444" }),
      { ...(await signed()), signature: await sarraf.signTypedData(buildShopMarkTypedData({ sarraf: sarraf.address, member: other.address, shop: true, issuedAt: BigInt(NOW) }, CHAIN, GUARD) as never) },
    ]) expect((await post(body)).statusCode).toBe(401);
    const down = server({ chain: { verifyTypedData: async () => { throw new Error("rpc down"); } } as never });
    expect((await down.post(await signed())).statusCode).toBe(401);
  });

  it("an old or future signature is refused, and an older one never goes over a newer one", async () => {
    const { post } = server();
    expect((await post(await signed({}, { at: NOW - 601 }))).statusCode).toBe(401);
    expect((await post(await signed({}, { at: NOW + 601 }))).statusCode).toBe(401);
    const older = await signed({ name: "نام قدیمی" }, { at: NOW - 5 });
    expect((await post(await signed())).statusCode).toBe(201);
    expect((await post(older)).statusCode).toBe(409);
  });

  it("two requests at once: one version for each signature", async () => {
    const { db, post } = server();
    const one = await signed();
    const codes = (await Promise.all([post(one), post(one), post(one)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409]);
    expect(db.prepare("SELECT COUNT(*) n FROM business_details").get()).toEqual({ n: 1 });
  });

  it("without the encryption key nothing is taken or given", async () => {
    const { db, post, get } = server({ key: null });
    expect((await post(await signed())).statusCode).toBe(503);
    expect((await get(sarraf.address)).statusCode).toBe(503);
    expect(db.prepare("SELECT COUNT(*) n FROM business_details").get()).toEqual({ n: 0 });
  });
});

describe("fields", () => {
  const bad = async (change: Partial<BusinessDetails>) => {
    const r = await server().post(await signed(change));
    return r.statusCode === 400 ? (r.json().fields ?? r.json().error) : r.statusCode;
  };

  it("each has its form and length", async () => {
    expect(await bad({ name: "" })).toEqual(["name"]);
    expect(await bad({ name: "x".repeat(81) })).toEqual(["name"]);
    expect(await bad({ name: "صرافی\u202eنمونه" })).toEqual(["name"]); // a hidden character
    expect(await bad({ address: "تهران" })).toEqual(["address"]);
    expect(await bad({ address: "x".repeat(301) })).toEqual(["address"]);
    expect(await bad({ address: "x".repeat(401) })).toBe("bad request");
    expect(await bad({ phone: "02188123456" })).toEqual(["phone"]);
    expect(await bad({ phone: "+98 21 8812 3456" })).toEqual(["phone"]); // right, but not the one spelling
    for (const since of [0, 1899, 2028]) expect(await bad({ since })).toEqual(["since"]);
    expect(await bad({ telegram: "a b" })).toEqual(["telegram"]);
    expect(await bad({ instagram: "a/b" })).toEqual(["instagram"]);
    expect(await bad({ website: "", telegram: "", instagram: "" })).toEqual(["page"]);
    for (const one of ["website", "telegram", "instagram"] as const)
      expect(await bad({ website: "", telegram: "", instagram: "", [one]: GIVEN[one] })).toBe(201);
  });

  it("only public https addresses", () => {
    for (const s of ["http://a.com", "ftp://a.com", "javascript:alert(1)", "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://a.com:8443/",
      "https://me:pw@a.com/", "https://localhost/", "https://printer.local/", "https://db.internal/", "https://a", "https://a.com./", `https://a.com/${"x".repeat(200)}`, "", "صرافی"])
      expect(publicHttpsUrl(s), s).toBeNull();
    expect(publicHttpsUrl(" Sarrafi.com ")).toBe("https://sarrafi.com/");
    expect(publicHttpsUrl("https://sarrafi.com/نرخ?id=1#x")).toBe("https://sarrafi.com/%D9%86%D8%B1%D8%AE");
  });

  it("what people type becomes the one spelling, which stays as it is", () => {
    const typed = { ...GIVEN, name: "  صرافی\t نمونه\u200f ", phone: "۰۰۹۸ (۲۱) ۸۸۱۲-۳۴۵۶", website: "sarrafi-nemooneh.com", telegram: "https://t.me/s/sarrafi_nemooneh", instagram: "https://www.instagram.com/sarrafi.nemooneh/?igsh=x" };
    expect(normalizeBusinessDetails(typed, 2027)).toEqual({ details: GIVEN, bad: [] });
    expect(normalizeBusinessDetails({ ...GIVEN, telegram: "@sarrafi_nemooneh" }, 2027).details.telegram).toBe("sarrafi_nemooneh");
    // A private channel's invitation, and a single post, are not a public page.
    for (const t of ["https://t.me/+AbCdEf123", "https://t.me/joinchat/AbCdEf", "https://t.me/sarrafi_nemooneh/12", "https://other.com/x"])
      expect(normalizeBusinessDetails({ ...GIVEN, telegram: t }, 2027).bad, t).toEqual(["telegram"]);
    expect(normalizeBusinessDetails({ ...GIVEN, instagram: "https://instagram.com/p/AbC" }, 2027).bad).toEqual(["instagram"]);
    for (const s of ["می‌خریم", "e\u200f\u0301 \u2066x\u2069\u0000", "\ud800a", " a \u200b b "]) expect(plainLine(plainLine(s))).toBe(plainLine(s));
    expect(plainLine("می‌خریم")).toBe("می‌خریم"); // the half-space is spelling
  });
});

describe("reading", () => {
  const asCollector = { authorization: `Bearer ${TOKEN}` };
  const check = (db: ReturnType<typeof openDb>, subjects: string[]) =>
    reconcile(db, [{ judges: () => true, wanted: subjects.map((subject) => ({ kind: "business-check", urgency: "routine", subject, ref: "", facts: {}, dueAt: null })) }], NOW, NOW);

  it("the sarraf, the maintainer, the approver and the collector, each what it needs", async () => {
    const { db, clock, post, get } = server();
    await post(await signed());
    clock.t = NOW + 60;
    await post(await signed({ phone: "+982188000000" }, { at: NOW + 60 }));
    const mine = await get(sarraf.address);
    expect(mine.json()).not.toHaveProperty("history");
    expect(mine.headers["cache-control"]).toBe("no-store");
    for (const who of [maintainer, approver])
      expect((await get(who.address)).json()).toEqual({ ...mine.json(), history: [
        { version: 1, at: NOW, deleted: false, details: GIVEN },
        { version: 2, at: NOW + 60, deleted: false, details: { ...GIVEN, phone: "+982188000000" } },
      ] });
    check(db, [SARRAF]);
    expect((await get(undefined, asCollector)).json()).toEqual({ details: { ...GIVEN, phone: "+982188000000" }, mark: sarrafSlug(SARRAF) });
  });

  it("nobody else: not a stranger, another sarraf, a replaced approver or a wrong token", async () => {
    let named = approver.address as string;
    const { db, post, get } = server({ roles: async () => ({ maintainer: maintainer.address, approver: named }) });
    await post(await signed());
    await post(await signed({ name: "صرافی دیگر" }, { by: other, as: other.address }));
    check(db, [SARRAF]);
    expect((await get(approver.address)).statusCode).toBe(200);
    named = stranger.address;
    const refused = [await get(), await get(other.address), await get(approver.address), await get(undefined, { authorization: "Bearer wrong" }), await get(undefined, { authorization: TOKEN })];
    expect(refused.map((r) => r.statusCode)).toEqual([401, 403, 403, 401, 401]);
    for (const r of refused) for (const s of secrets) expect(r.body).not.toContain(s);
  });

  it("the collector reads them only while a check of that sarraf is open", async () => {
    const { db, post, get } = server();
    await post(await signed());
    const codes = [];
    for (const open of [[], [other.address], [SARRAF], []]) {
      check(db, open);
      codes.push((await get(undefined, asCollector)).statusCode);
    }
    expect(codes).toEqual([404, 404, 200, 404]);
  });

  it("while the chain does not say who decides, only the sarraf reads", async () => {
    for (const roles of [{ maintainer: null, approver: undefined }, { maintainer: maintainer.address, approver: undefined }, { maintainer: null, approver: null }]) {
      const { post, get } = server({ roles: async () => roles });
      await post(await signed());
      expect((await get(approver.address)).statusCode).toBe(503);
      expect((await get(sarraf.address)).statusCode).toBe(200);
    }
  });

  it("a short name that two accounts share proves nothing: the whole address is used", async () => {
    for (const appears of ["by a deposit", "by its details"]) {
      const { post, get, db } = server();
      await post(await signed());
      twin.of = other.address.toLowerCase();
      expect((await get(sarraf.address)).json().mark).toBe(sarrafSlug(SARRAF));
      if (appears === "by a deposit") upsertEvents(db, [event("Deposited", NOW, { sarraf: twin.of, amount: "1" }, "reservePool")]);
      else await post(await signed({}, { by: other, as: other.address }));
      expect((await get(sarraf.address)).json().mark, appears).toBe(SARRAF);
    }
  });
});

describe("private", () => {
  it("in no other answer, not in the log, and no error repeats what was sent", async () => {
    const said: string[] = [];
    for (const k of ["log", "info", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation((...a) => void said.push(a.map(String).join(" ")));
    const { app, db, deps, post } = server();
    upsertEvents(db, [event("Deposited", NOW - 9, { amount: "9000000000" }, "reservePool"), event("BusinessApproved", NOW - 8, { at: String(NOW - 8) }), event("Certified", NOW - 7)]);
    registerPrivateReads(app, { ...deps, maintainer: async () => maintainer.address, isSarraf: () => true, partyOf: () => ({ kind: "other" }) as never });
    registerAdminRoutes(app, { ...deps, maintainer: async () => maintainer.address, profilesPath: join(mkdtempSync(join(tmpdir(), "business-")), "p.json") });
    await post(await signed());
    const answers: string[] = [];
    for (const who of [undefined, sarraf.address, maintainer.address, other.address])
      for (const url of ["/snapshot", `/sarraf/${SARRAF}`, `/sarraf/${SARRAF}/activity`, `/member/${SARRAF}`, `/member/${SARRAF}/activity`, "/admin/sarrafs"])
        answers.push((await app.inject({ url, headers: who ? { "x-who": who } : {} })).body);
    expect(answers.some((a) => a.includes(SARRAF))).toBe(true);

    const wrong = await signed({ phone: "02188123456" });
    const errors = [
      await post(wrong),
      await post({ ...wrong, update: { ...wrong.update, action: GIVEN.name } }),
      await post({ ...(await signed()), signature: `0x${"ab".repeat(65)}` }),
      await app.inject({ method: "POST", url: "/business-details", headers: { "content-type": "application/json" }, payload: `{"update": ${GIVEN.telegram}` }),
      await app.inject({ method: "POST", url: "/business-details", headers: { "content-type": "application/json" }, payload: JSON.stringify({ x: GIVEN.telegram.repeat(2000) }) }),
      await app.inject({ url: `/business-details/${GIVEN.telegram}`, headers: { "x-who": sarraf.address } }),
    ];
    expect(errors.map((e) => e.statusCode)).toEqual([400, 400, 401, 400, 413, 400]);
    db.exec("DROP TABLE business_details");
    const broken = await post(await signed({}, { at: NOW + 1 }));
    expect(broken.json()).toEqual({ error: "internal error" });
    for (const s of [...secrets, "02188123456"])
      for (const text of [...answers, ...errors.map((e) => e.body), broken.body, ...said]) expect(text).not.toContain(s);
  });
});

describe("limits", () => {
  it(`${CHANGES_PER_DAY} versions a day; sending the same again makes none; deleting is always possible`, async () => {
    const { clock, db, post } = server();
    const send = async (d: Partial<BusinessDetails>, action: "set" | "delete" = "set") => {
      clock.t += 300; // slower than the limit per address
      return (await post(await signed(d, { at: clock.t, action }))).statusCode;
    };
    for (let i = 0; i < CHANGES_PER_DAY; i++) expect(await send({ since: 2000 + i })).toBe(201);
    expect(await send({ since: 2000 + CHANGES_PER_DAY - 1 })).toBe(200);
    expect(await send({ since: 1999 })).toBe(429);
    expect(await send({}, "delete")).toBe(200);
    expect(await send({ since: 1999 })).toBe(429);
    clock.t += DAY;
    expect(await send({ since: 1999 })).toBe(201);
    expect(db.prepare("SELECT MAX(version) v FROM business_details").get()).toEqual({ v: CHANGES_PER_DAY + 2 });
  });

  it("a flood from one address stops before the signature check", async () => {
    const verify = vi.fn(async () => false);
    const { post } = server({ chain: { verifyTypedData: verify } as never });
    const body = await signed();
    const codes = [];
    for (let i = 0; i < POST_RATE.burst + 2; i++) codes.push((await post(body)).statusCode);
    expect(codes.slice(-3)).toEqual([401, 429, 429]);
    expect(verify).toHaveBeenCalledTimes(POST_RATE.burst);
  });

  it("when strangers' keys have filled the list, an account with 1 USDT in the pool still gets in", async () => {
    const { db, post, get } = server({}, false);
    const add = db.prepare("INSERT INTO business_details (sarraf, version, slug, issued_at, at) VALUES (?, 1, '', 1, 1)");
    db.transaction(() => { for (let i = 0; i < MAX_ACCOUNTS; i++) add.run(`0x${i.toString(16).padStart(40, "0")}`); })();
    expect((await post(await signed())).statusCode).toBe(503);
    upsertEvents(db, [event("Deposited", NOW, { amount: "1000000" }, "reservePool")]);
    expect((await post(await signed())).statusCode).toBe(201);
    // And a read does not hash them all.
    hashed.mockClear();
    expect((await get(sarraf.address)).statusCode).toBe(200);
    expect(hashed.mock.calls.length).toBeLessThan(5);
  });
});

describe("the check", () => {
  const at = (t: number) => String(t);

  it("whatever happened last decides the state", () => {
    const given = (t: number) => ({ at: t, given: true });
    const yes = (t: number) => ({ approved: true, at: t, reason: null });
    const no = (t: number) => ({ approved: false, at: t, reason: "closed" });
    const ask = (t: number) => ({ at: t, text: "phone" });
    expect(businessState(undefined, undefined, undefined)).toEqual({ state: "none", request: null });
    expect(businessState(undefined, undefined, yes(5)).state).toBe("approved");
    expect(businessState(given(5), undefined, undefined).state).toBe("checking");
    expect(businessState(given(5), undefined, yes(6)).state).toBe("approved");
    expect(businessState(given(6), undefined, yes(5)).state).toBe("checking");
    expect(businessState(given(5), undefined, yes(5)).state).toBe("checking"); // same second: checked once more
    expect(businessState(given(5), undefined, no(6))).toEqual({ state: "change", request: "closed" });
    expect(businessState(given(7), undefined, no(6)).state).toBe("checking");
    expect(businessState(given(5), ask(5), undefined)).toEqual({ state: "change", request: "phone" });
    expect(businessState(given(5), ask(7), yes(6)).state).toBe("change");
    expect(businessState(given(5), ask(6), yes(7)).state).toBe("approved");
    expect(businessState({ at: 7, given: false }, undefined, yes(6)).state).toBe("none");
  });

  it("waits for an answer from the first sending, and again after every change, each with its own ref", async () => {
    const { clock, db, post, get, see } = server();
    const waiting = () => businessChanges(db, allEvents(db));
    expect(waiting()).toEqual([]);
    await post(await signed());
    expect(waiting()).toEqual([{ sarraf: SARRAF, ref: "details-1", changedAt: NOW, deleted: false }]);
    await see(1);
    upsertEvents(db, [event("BusinessApproved", NOW + 50, { at: at(NOW + 50) })]);
    expect((await get(sarraf.address)).json()).toMatchObject({ state: "approved", approvedAt: NOW + 50 });
    expect(waiting()).toEqual([]);

    clock.t = NOW + 100;
    expect((await post(await signed({ website: "https://new-site.com/" }, { at: NOW + 100 }))).json()).toMatchObject({ state: "checking", approvedAt: NOW + 50, version: 2 });
    expect(waiting()).toEqual([{ sarraf: SARRAF, ref: "details-2", changedAt: NOW + 100, deleted: false }]);
    clock.t = NOW + 200;
    await post(await signed({ website: "https://newer-site.com/" }, { at: NOW + 200 }));
    expect(waiting().map((c) => c.ref)).toEqual(["details-3"]);

    await see(3);
    upsertEvents(db, [event("BusinessApproved", NOW + 300, { at: at(NOW + 300) })]);
    expect(waiting()).toEqual([]);
    clock.t = NOW + 400;
    await post(await signed({}, { at: NOW + 400, action: "delete" }));
    expect((await get(sarraf.address)).json()).toMatchObject({ state: "none", details: null, approvedAt: NOW + 300 });
    expect(waiting()).toMatchObject([{ ref: "details-4", deleted: true }]);

    // Withdrawn: the approver has answered. New details: look again.
    upsertEvents(db, [event("BusinessApprovalWithdrawn", NOW + 500, { from: at(NOW + 9999), reason: "no details" })]);
    expect(waiting()).toEqual([]);
    expect((await get(sarraf.address)).json()).toMatchObject({ state: "change", request: "no details", approvedAt: NOW + 300 });
    clock.t = NOW + 600;
    await post(await signed({}, { at: NOW + 600 }));
    expect(waiting()).toMatchObject([{ ref: "details-5", deleted: false }]);
  });

  it("an approval answers only the version the approver had on the screen", async () => {
    const { clock, db, post, get, see } = server();
    const waiting = () => businessChanges(db, allEvents(db)).map((c) => c.ref);
    const approve = (t: number) => upsertEvents(db, [event("BusinessApproved", t, { at: at(t) })]);
    await post(await signed());
    expect(await see(1)).toBe(200);
    clock.t = NOW + 10;
    await post(await signed({ name: "نام دیگر" }, { at: NOW + 10 }));
    approve(NOW + 20); // signed with version 1 on the screen
    expect(waiting()).toEqual(["details-2"]);
    expect((await get(sarraf.address)).json()).toMatchObject({ state: "checking", approvedAt: NOW + 20 });

    clock.t = NOW + 30;
    expect(await see(1)).toBe(409);
    expect(await see(2)).toBe(200); // looked at after that approval: still no answer to it
    expect(waiting()).toEqual(["details-2"]);
    approve(NOW + 40);
    expect(waiting()).toEqual([]);
    expect((await get(sarraf.address)).json().state).toBe("approved");
    clock.t = NOW + 50;
    expect(await see(2)).toBe(200); // and once more: the approval stands
    expect(waiting()).toEqual([]);
  });

  it("an approval without a record of what was seen leaves the check open; reading alone makes no record", async () => {
    const { db, post, get } = server();
    await post(await signed());
    expect((await get(approver.address)).statusCode).toBe(200);
    upsertEvents(db, [event("BusinessApproved", NOW + 5, { at: at(NOW + 5) })]);
    expect(businessChanges(db, allEvents(db)).map((c) => c.ref)).toEqual(["details-1"]);
  });

  it("only whoever decides records what was seen", async () => {
    const codes = async (roles: { maintainer: string | null; approver: string | null | undefined }) => {
      const { post, see } = server({ roles: async () => roles });
      await post(await signed());
      return [await see(1, ""), await see(1, sarraf.address), await see(1, maintainer.address), await see(1, approver.address)];
    };
    expect(await codes({ maintainer: maintainer.address, approver: approver.address })).toEqual([401, 403, 403, 200]);
    expect(await codes({ maintainer: maintainer.address, approver: null })).toEqual([401, 403, 200, 403]);
    expect(await codes({ maintainer: maintainer.address, approver: undefined })).toEqual([401, 503, 503, 503]);
  });

  it("less than 1 USDT in the pool opens no check, and taking it out again closes it", async () => {
    const { db, post, get } = server({}, false);
    await post(await signed());
    const pool = (name: string, t: number, args: Record<string, string>) => upsertEvents(db, [event(name, t, args, "reservePool")]);
    const open = () => businessChanges(db, allEvents(db)).length;
    pool("Deposited", NOW + 1, { amount: "1000000" });
    pool("IssuanceFeeCharged", NOW + 1, { amount: "1000000", fee: "1" });
    expect([open(), (await get(sarraf.address)).json().state]).toEqual([0, "waiting"]);
    pool("Deposited", NOW + 2, { amount: "1" });
    expect([open(), (await get(sarraf.address)).json().state]).toEqual([1, "checking"]);
    pool("Redeemed", NOW + 3, { amount: "1", holder: SARRAF, fee: "0" });
    expect(open()).toBe(0);
  });

  it("an account without USDT in the pool can send them, and its check starts with the first deposit", async () => {
    const { db, post, get } = server({}, false);
    expect((await post(await signed())).json().state).toBe("waiting");
    expect(businessChanges(db, allEvents(db))).toEqual([]);
    upsertEvents(db, [event("Deposited", NOW + 5, { amount: "1000000" }, "reservePool")]);
    expect((await get(sarraf.address)).json().state).toBe("checking");
    expect(businessChanges(db, allEvents(db))).toHaveLength(1);
  });

  it("times are the chain's: on a chain running ahead a change is still after the approval", async () => {
    const { db, post } = server();
    upsertEvents(db, [event("BusinessApproved", NOW + 30 * DAY, { at: at(NOW + 30 * DAY) })]);
    expect((await post(await signed())).json()).toMatchObject({ state: "checking", changedAt: NOW + 30 * DAY });
    expect(businessChanges(db, allEvents(db))).toHaveLength(1);
  });

  it("deleting wipes every version and the request; the times stay for whoever decides", async () => {
    const { clock, db, post, get } = server();
    await post(await signed());
    await post(await signed({ since: 2017 }, { at: NOW + 1 }));
    await post(await asks("Please show the phone number on the website.", 2, NOW + 2), "/business-details/request");
    clock.t = NOW + 60;
    await post(await signed({}, { at: NOW + 60, action: "delete" }));
    expect(db.prepare("SELECT COUNT(*) n FROM business_details WHERE sealed IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) n FROM business_requests WHERE sealed IS NOT NULL").get()).toEqual({ n: 0 });
    expect((await get(approver.address)).json()).toMatchObject({ state: "none", request: null, history: [
      { version: 1, at: NOW, deleted: false, details: null }, { version: 2, at: NOW, deleted: false, details: null }, { version: 3, at: NOW + 60, deleted: true, details: null },
    ] });
    expect((await post(await signed({}, { at: NOW + 61, action: "delete" }))).statusCode).toBe(409);
    expect((await post(await signed({}, { at: NOW + 62 }))).json()).toMatchObject({ state: "checking", version: 4 });
  });
});

describe("asking for a change", () => {
  const URL = "/business-details/request";

  it("the approver's words reach the sarraf until it sends again, even unchanged", async () => {
    const { clock, post, get } = server();
    await post(await signed());
    expect((await post(await asks("The phone number is not on your website."), URL)).statusCode).toBe(201);
    expect((await get(sarraf.address)).json()).toMatchObject({ state: "change", request: "The phone number is not on your website." });
    clock.t = NOW + 60;
    expect((await post(await signed({}, { at: NOW + 60 }))).json()).toMatchObject({ state: "checking", request: null, version: 2 });
    // About a version that is gone: refused.
    expect((await post(await asks("Again.", 1, NOW + 61), URL)).statusCode).toBe(409);
  });

  it("can be taken back; a replay cannot bring it back", async () => {
    const { post, get } = server();
    await post(await signed());
    const ask = await asks("Wrong phone.");
    await post(ask, URL);
    expect((await post(await asks("", 1, NOW + 1), URL)).json()).toMatchObject({ state: "checking", request: null });
    expect((await post(ask, URL)).statusCode).toBe(409);
    expect((await get(sarraf.address)).json().state).toBe("checking");
  });

  it("only from the one who decides, as for every business check: the maintainer while no approver is named", async () => {
    const codes = async (roles: { maintainer: string | null; approver: string | null | undefined }) => {
      const { post } = server({ roles: async () => roles });
      await post(await signed());
      const by = async (who: PrivateKeyAccount) => (await post(await asks("x", 1, NOW, who), URL)).statusCode;
      return [await by(sarraf), await by(maintainer), await by(approver)];
    };
    expect(await codes({ maintainer: maintainer.address, approver: approver.address })).toEqual([403, 403, 201]);
    expect(await codes({ maintainer: maintainer.address, approver: null })).toEqual([403, 201, 403]);
    expect(await codes({ maintainer: maintainer.address, approver: undefined })).toEqual([503, 503, 503]);
  });

  it("only about details that exist, signed by that account, in plain text", async () => {
    const { post } = server();
    expect((await post(await asks("x"), URL)).statusCode).toBe(409);
    await post(await signed());
    expect((await post(await asks("x", 1, NOW, sarraf, approver.address), URL)).statusCode).toBe(401);
    expect((await post(await asks("x", 1, NOW - 601), URL)).statusCode).toBe(401);
    expect((await post(await asks("x".repeat(301)), URL)).statusCode).toBe(400);
    expect((await post(await asks("a\u202eb"), URL)).statusCode).toBe(400);
  });
});

describe("from the form to the decision", () => {
  it("one open check at a time, whatever the sarraf sends, deposits or deletes", async () => {
    const clock = { t: NOW };
    const FACTS = ["backing", "average", "minimum", "changedAt", "approvedAt", "deleted"];
    const { since: _, ...words } = GIVEN;
    const PRIVATE = Object.values(words).filter(Boolean);
    expect(PRIVATE.length).toBeGreaterThan(4);
    const db = openDb(":memory:");
    const app = Fastify();
    const service = mountMaintainer(app, {
      db, startBlock: 0n, guard: GUARD, reader, collector, gas: () => [], now: () => clock.t,
      maintainer: async () => maintainer.address,
      businessChanges: (events) => businessChanges(db, events),
      chain: { head: async () => 0n, headTime: async () => clock.t, approver: async () => approver.address, claims: null },
    });
    registerBusinessDetails(app, { db, chainId: CHAIN, guard: GUARD, chain: { verifyTypedData: (x: any) => verifyTypedData(x) }, reader, collector, roles: service.roles, key: KEY, now: () => clock.t }); // eslint-disable-line @typescript-eslint/no-explicit-any
    const send = async (d: Partial<BusinessDetails>, action: "set" | "delete" = "set") =>
      (await app.inject({ method: "POST", url: "/business-details", payload: await signed(d, { at: clock.t, action }) })).json().state;
    const chain = (...e: Parameters<typeof event>[]) => upsertEvents(db, e.map((x) => event(...x)));
    const as = { approver: { "x-who": approver.address }, collector: { authorization: `Bearer ${TOKEN}` } };
    /** After the next pass of the rules. */
    const open = async () => {
      clock.t += 60;
      await service.afterSync();
      const { decisions } = (await app.inject({ url: "/maintainer/decisions", headers: as.approver })).json();
      // Facts are stored in clear and survive a deletion: none of what was given may get there.
      for (const d of decisions) expect(FACTS).toEqual(expect.arrayContaining(Object.keys(d.facts)));
      const stored = JSON.stringify(db.prepare("SELECT * FROM maintainer_decisions").all());
      for (const v of PRIVATE) expect(stored).not.toContain(v);
      return decisions.map((d: { kind: string; ref: string; evidence: unknown[] }) => `${d.kind} ${d.ref} ${d.evidence.length}`.trim());
    };
    const evidence = (ref: string) => app.inject({
      method: "POST", url: `/maintainer/decisions/${encodeURIComponent(`business-check:${SARRAF}:${ref}`)}/evidence`, headers: as.collector,
      payload: { evidence: [{ check: "phone", verdict: "ok", found: "x", checkedAt: clock.t }], recommendation: null },
    });
    const collected = async () => (await app.inject({ url: `/business-details/${SARRAF}`, headers: as.collector })).statusCode;

    expect(await send({})).toBe("waiting");
    expect([await open(), await collected()]).toEqual([[], 404]);
    chain(["Deposited", clock.t, { amount: "1000000" }, "reservePool"]);
    expect([await open(), await collected()]).toEqual([["business-check details-1 0"], 200]);
    expect((await evidence("details-1")).statusCode).toBe(200);
    chain(["Deposited", clock.t, { amount: "9000000000" }, "reservePool"]); // now the deposit asks for one as well
    expect(await open()).toEqual(["business-check details-1 1"]);

    expect(await send({ since: 2015 })).toBe("checking");
    expect(await open()).toEqual(["business-check details-2 0"]); // nothing found for other details
    expect((await evidence("details-1")).statusCode).toBe(404);
    await send({}, "delete");
    expect(await open()).toEqual(["business-check  0"]); // the deposit's own
    await send({});
    expect(await open()).toEqual(["business-check details-4 0"]);

    expect((await app.inject({ method: "POST", url: "/business-details/seen", headers: as.approver, payload: { sarraf: SARRAF, version: 4 } })).statusCode).toBe(200);
    chain(["BusinessApproved", clock.t, { at: String(clock.t) }]);
    expect([await open(), await collected()]).toEqual([[], 404]);
    await send({ since: 2014 });
    expect(await open()).toEqual(["business-recheck details-5 0"]);
    await send({}, "delete");
    expect(await open()).toEqual(["business-recheck details-6 0"]);
    chain(["BusinessApprovalWithdrawn", clock.t, { from: String(clock.t + 7 * DAY), reason: "no details" }]);
    expect(await open()).toEqual([]);
    clock.t += 8 * DAY;
    expect(await open()).toEqual([]); // answered, and nothing new since
    await send({});
    expect(await open()).toEqual(["business-check details-7 0"]);
  });
});
