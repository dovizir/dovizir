// The public "my sarraf does not use Dovizir" form: what is stored, for how
// long, and who can read it.
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { ipKey, mountSarrafRequests, openSarrafRequestsDb, RETENTION_SECONDS, type SarrafRequest } from "../src/sarraf-requests.js";
import { loadDataKey, seal } from "../src/toman-crypto.js";

const MAINTAINER = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x2222222222222222222222222222222222222222";
const KEY = loadDataKey({ SARRAF_REQUEST_KEY: "ab".repeat(32) }, "SARRAF_REQUEST_KEY");
const good = { city: "مشهد", sarrafName: "صرافی نمونه", sarrafContact: "@sample_page", visitorContact: "sara@example.org" };

function setup(o: { key?: typeof KEY; maxRows?: number; maintainer?: string | null; path?: string } = {}) {
  const app = Fastify({ trustProxy: "loopback" });
  const clock = { t: 1_800_000_000 };
  const db = openSarrafRequestsDb(o.path ?? ":memory:");
  const mounted = mountSarrafRequests(app, {
    db,
    key: o.key === undefined ? KEY : o.key,
    // Test stand-in for ramp-routes' reader: the header names the session holder.
    reader: (req) => (req.headers["x-who"] as string) ?? null,
    maintainer: async () => (o.maintainer === undefined ? MAINTAINER : o.maintainer),
    now: () => clock.t,
    maxRows: o.maxRows,
  });
  const who = (w?: string) => (w ? { "x-who": w } : {});
  return {
    app,
    db,
    clock,
    purge: mounted.purge,
    rows: () => db.prepare("SELECT * FROM sarraf_requests").all() as { id: string; details: string }[],
    post: (payload: unknown, ip = "1.2.3.4") =>
      app.inject({ method: "POST", url: "/sarraf-requests", payload: payload as object, headers: { "x-forwarded-for": ip } }),
    list: (w?: string) => app.inject({ method: "GET", url: "/admin/sarraf-requests", headers: who(w) }),
    contacted: (id: string, contacted: unknown, w?: string) =>
      app.inject({ method: "POST", url: `/admin/sarraf-requests/${id}/contacted`, payload: { contacted }, headers: who(w) }),
    del: (id: string, w?: string) => app.inject({ method: "DELETE", url: `/admin/sarraf-requests/${id}`, headers: who(w) }),
  };
}
const requests = (r: { json: () => unknown }) => (r.json() as { requests: SarrafRequest[] }).requests;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sending the form", () => {
  it("stores it encrypted; the reply carries nothing typed", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sarraf-requests-")), "r.db");
    const s = setup({ path });
    const r = await s.post(good);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ ok: true });
    const file = readFileSync(path);
    for (const typed of [...Object.values(good), "1.2.3.4"]) expect(file.includes(Buffer.from(typed))).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(requests(await s.list(MAINTAINER))[0]).toMatchObject({ createdAt: s.clock.t, contactedAt: null, details: good });
  });

  it.each([
    ["ticked", { mayTellSarraf: true }, true],
    ["not ticked", { mayTellSarraf: false }, false],
    ["no answer", {}, false],
    ["ticked without a contact", { mayTellSarraf: true, visitorContact: " " }, false],
  ])("may we tell the sarraf who asked: %s", async (_n, extra, answer) => {
    const s = setup();
    expect((await s.post({ ...good, ...extra })).statusCode).toBe(201);
    expect(requests(await s.list(MAINTAINER))[0].details?.mayTellSarraf).toBe(answer);
    // Encrypted with the rest: the row has no column that gives it away.
    expect(Object.keys(s.rows()[0]).sort()).toEqual(["contacted_at", "created_at", "details", "id"]);
    expect(s.rows()[0].details).toMatch(/^v1\./);
  });

  it("an entry stored without the answer reads as no", async () => {
    const s = setup();
    const id = "1".repeat(24);
    s.db
      .prepare("INSERT INTO sarraf_requests (id, created_at, details) VALUES (?, ?, ?)")
      .run(id, s.clock.t, seal(KEY, JSON.stringify(good), `sarraf-request|${id}`));
    expect(requests(await s.list(MAINTAINER))[0].details).toEqual({ ...good, mayTellSarraf: false });
  });

  it("needs only the city and the name", async () => {
    const s = setup();
    expect((await s.post({ city: "Herat", sarrafName: "Ahmad" })).statusCode).toBe(201);
    expect((await s.post({ city: "Herat", sarrafName: "Ahmad", sarrafContact: " ", visitorContact: "" })).statusCode).toBe(201);
    for (const x of requests(await s.list(MAINTAINER)))
      expect(x.details).toEqual({ city: "Herat", sarrafName: "Ahmad", sarrafContact: null, visitorContact: null, mayTellSarraf: false });
  });

  it("without a key it refuses, and stores nothing", async () => {
    const s = setup({ key: null });
    expect((await s.post(good)).statusCode).toBe(503);
    expect(s.rows()).toEqual([]);
    expect((await s.list(MAINTAINER)).json()).toEqual({ accepting: false, requests: [] });
  });

  it.each([
    ["no city", { sarrafName: "x" }],
    ["empty city", { ...good, city: "   " }],
    ["punctuation only", { ...good, sarrafName: "--" }],
    ["invisible characters only", { ...good, sarrafName: "\u202a\u202c\u200c" }],
    ["long city", { ...good, city: "a".repeat(81) }],
    ["long name", { ...good, sarrafName: "a".repeat(101) }],
    ["long sarraf contact", { ...good, sarrafContact: "a".repeat(201) }],
    ["long own contact", { ...good, visitorContact: "a".repeat(201) }],
    ["a number", { ...good, city: 5 }],
    ["a tick that is not yes or no", { ...good, mayTellSarraf: "aaaa" }],
    ["an extra field", { ...good, card: "aaaa" }],
  ])("refuses %s without echoing input", async (_n, body) => {
    const s = setup();
    const r = await s.post(body);
    expect(r.statusCode).toBe(400);
    expect(r.body).not.toContain("aaaa");
    expect(s.rows()).toEqual([]);
  });

  it("limits the body size", async () => {
    expect((await setup().post({ ...good, city: "a".repeat(20_000) })).statusCode).toBe(413);
  });

  it("removes invisible direction marks and line breaks, and keeps the Persian half-space", async () => {
    const s = setup();
    await s.post({ city: " تهران\n", sarrafName: "صرافی می‌خواهم", sarrafContact: "\u202a+98 21 0000\u202c" });
    expect(requests(await s.list(MAINTAINER))[0].details).toMatchObject({
      city: "تهران",
      sarrafName: "صرافی می‌خواهم",
      sarrafContact: "+98 21 0000",
    });
  });

  it("a filled spam trap gets the usual answer, and nothing is stored", async () => {
    const s = setup();
    const r = await s.post({ ...good, topic: "buy now" });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ ok: true });
    expect(s.rows()).toEqual([]);
    expect((await s.post({ ...good, topic: "" })).statusCode).toBe(201);
    expect(s.rows()).toHaveLength(1);
  });

  it("limits each sender, and the list as a whole", async () => {
    const s = setup();
    for (let i = 0; i < 10; i++) expect((await s.post(good)).statusCode).toBe(201);
    const r = await s.post(good);
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect((await s.post(good, "5.6.7.8")).statusCode).toBe(201);
    s.clock.t += 3600;
    expect((await s.post(good)).statusCode).toBe(201);

    const full = setup({ maxRows: 1 });
    expect((await full.post(good)).statusCode).toBe(201);
    expect((await full.post(good)).statusCode).toBe(503);
  });

  it("a flood from many addresses meets the shared limit", async () => {
    const s = setup();
    for (let i = 0; i < 500; i++) await s.post(good, `10.0.${i >> 8}.${i & 255}`);
    expect(s.rows()).toHaveLength(500);
    expect((await s.post(good, "10.9.9.9")).statusCode).toBe(429);
  }, 30_000); // 501 requests: slow on a busy machine

  it("the limit key hides the address, and counts an IPv6 /64 as one sender", () => {
    const salt = Buffer.alloc(32, 1);
    const k = (ip: string) => ipKey(salt, ip);
    expect(k("1.2.3.4")).not.toContain("1.2.3.4");
    expect(k("1.2.3.4")).not.toBe(ipKey(Buffer.alloc(32, 2), "1.2.3.4"));
    expect(k("::ffff:1.2.3.4")).toBe(k("1.2.3.4"));
    expect(k("1.2.3.4")).not.toBe(k("1.2.3.5"));
    expect(k("2001:db8:1:2::1")).toBe(k("2001:0db8:1:2:aaaa:bbbb:cccc:dddd"));
    expect(k("2001:db8:1:2::1")).not.toBe(k("2001:db8:1:3::1"));
    expect(k("2001:db8::1")).toBe(k("2001:db8:0:0:5::"));
  });

  it("logs nothing that was typed", async () => {
    const out: string[] = [];
    for (const m of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, m).mockImplementation((...a) => void out.push(a.join(" ")));
    const s = setup();
    await s.post(good);
    await s.post({ ...good, card: "x" });
    await s.list(MAINTAINER);
    expect(out).toEqual([]);
  });
});

describe("deletion after 90 days", () => {
  it("deletes on the day, not before", async () => {
    const s = setup();
    await s.post(good);
    s.clock.t += RETENTION_SECONDS - 1;
    expect(s.purge()).toBe(0);
    s.clock.t += 1;
    expect(s.purge()).toBe(1);
    expect(s.rows()).toEqual([]);
  });

  it("runs by itself every hour, also without a key and for contacted rows", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const path = join(mkdtempSync(join(tmpdir(), "sarraf-requests-")), "r.db");
    const first = setup({ path });
    await first.post(good);
    await first.contacted(first.rows()[0].id, true, MAINTAINER);

    const s = setup({ path, key: null });
    s.clock.t += RETENTION_SECONDS;
    expect(s.rows()).toHaveLength(1);
    vi.advanceTimersByTime(3_600_000);
    expect(s.rows()).toEqual([]);
  });

  it("runs at start, after the server was off", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sarraf-requests-")), "r.db");
    const old = setup({ path });
    await old.post(good);
    old.db.prepare("UPDATE sarraf_requests SET created_at = created_at - ?").run(RETENTION_SECONDS);
    expect(setup({ path }).rows()).toEqual([]);
  });

  it("the list never shows an expired row", async () => {
    const s = setup();
    await s.post(good);
    s.clock.t += RETENTION_SECONDS;
    expect(requests(await s.list(MAINTAINER))).toEqual([]);
  });
});

describe("the maintainer's list", () => {
  it("only the maintainer reads, marks or deletes", async () => {
    const s = setup();
    await s.post(good);
    const id = s.rows()[0].id;
    for (const [who, code] of [[undefined, 401], [STRANGER, 403]] as const) {
      const r = await s.list(who);
      expect(r.statusCode).toBe(code);
      expect(r.body).not.toContain("sara");
      expect((await s.contacted(id, true, who)).statusCode).toBe(code);
      expect((await s.del(id, who)).statusCode).toBe(code);
    }
    expect(requests(await s.list(MAINTAINER))[0].contactedAt).toBeNull();
    expect((await s.list(MAINTAINER)).headers["cache-control"]).toBe("no-store");
  });

  it("marks as contacted, takes it back, and deletes", async () => {
    const s = setup();
    await s.post(good);
    const id = s.rows()[0].id;
    expect((await s.contacted(id, true, MAINTAINER)).statusCode).toBe(200);
    expect(requests(await s.list(MAINTAINER))[0].contactedAt).toBe(s.clock.t);
    expect((await s.contacted(id, false, MAINTAINER)).statusCode).toBe(200);
    expect(requests(await s.list(MAINTAINER))[0].contactedAt).toBeNull();
    expect((await s.contacted(id, "yes", MAINTAINER)).statusCode).toBe(400);
    expect((await s.contacted("f".repeat(24), true, MAINTAINER)).statusCode).toBe(404);
    expect((await s.del("1 OR 1=1", MAINTAINER)).statusCode).toBe(400);
    expect((await s.del(id, MAINTAINER)).statusCode).toBe(200);
    expect((await s.del(id, MAINTAINER)).statusCode).toBe(404);
    expect(s.rows()).toEqual([]);
  });

  it("fails closed when the maintainer cannot be read", async () => {
    expect((await setup({ maintainer: null }).list(MAINTAINER)).statusCode).toBe(503);
  });

  it("a row moved to another id does not open, but can still be deleted", async () => {
    const s = setup();
    await s.post(good);
    const id = "0".repeat(24);
    s.db.prepare("UPDATE sarraf_requests SET id = ?").run(id);
    expect(requests(await s.list(MAINTAINER))[0]).toMatchObject({ id, details: null });
    expect((await s.del(id, MAINTAINER)).statusCode).toBe(200);
  });
});
