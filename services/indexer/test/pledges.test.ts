// Donor pledge register: off by default, public write is limited, reads and
// deletes need the maintainer's read session.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { openDb } from "../src/db.js";
import { mountPledges } from "../src/pledges.js";

const MAINTAINER = "0x1111111111111111111111111111111111111111";
const good = { name: "Sara", email: "Sara@Example.org", amountUsd: 500, note: "hello", consent: true };

function setup(o: { env?: Record<string, string>; maxRows?: number; maintainer?: string | null } = {}) {
  const app = Fastify({ trustProxy: "loopback" });
  const db = openDb(":memory:");
  const on = mountPledges(app, o.env ?? { FEATURE_DONOR_PLEDGES: "1" }, {
    db,
    // Test stand-in for ramp-routes' reader: the header names the session holder.
    reader: (req) => (req.headers["x-who"] as string) ?? null,
    maintainer: async () => (o.maintainer === undefined ? MAINTAINER : o.maintainer),
    maxRows: o.maxRows,
  });
  const post = (payload: unknown, ip = "1.2.3.4") =>
    app.inject({ method: "POST", url: "/pledges", payload: payload as object, headers: { "x-forwarded-for": ip } });
  const list = (who?: string) => app.inject({ method: "GET", url: "/admin/pledges", headers: who ? { "x-who": who } : {} });
  const del = (id: number | string, who?: string) =>
    app.inject({ method: "DELETE", url: `/admin/pledges/${id}`, headers: who ? { "x-who": who } : {} });
  return { app, db, on, post, list, del };
}

describe("donor pledges", () => {
  it.each([{}, { FEATURE_DONOR_PLEDGES: "0" }, { FEATURE_DONOR_PLEDGES: "" }, { FEATURE_DONOR_PLEDGES: "true" }])(
    "is off with env %j: no routes, no table",
    async (env) => {
      const s = setup({ env: env as Record<string, string> });
      expect(s.on).toBe(false);
      expect((await s.post(good)).statusCode).toBe(404);
      expect((await s.list(MAINTAINER)).statusCode).toBe(404);
      expect(s.db.prepare("SELECT name FROM sqlite_master WHERE name = 'pledges'").get()).toBeUndefined();
    },
  );

  it("stores a pledge; the reply carries nothing personal", async () => {
    const s = setup();
    const r = await s.post(good);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ ok: true });
    const out = (await s.list(MAINTAINER)).json();
    expect(out.totalUsd).toBe(500);
    expect(out.pledges[0]).toMatchObject({ name: "Sara", email: "sara@example.org", amountUsd: 500, note: "hello" });
  });

  it("only the maintainer reads or deletes", async () => {
    const s = setup();
    await s.post(good);
    const id = (await s.list(MAINTAINER)).json().pledges[0].id;
    for (const [who, code] of [[undefined, 401], ["0x2222222222222222222222222222222222222222", 403]] as const) {
      const a = await s.list(who);
      expect(a.statusCode).toBe(code);
      expect(a.body).not.toContain("sara");
      expect((await s.del(id, who)).statusCode).toBe(code);
    }
    expect((await s.list(MAINTAINER)).headers["cache-control"]).toBe("no-store");
    expect((await s.del(id, MAINTAINER)).statusCode).toBe(200);
    expect((await s.del(id, MAINTAINER)).statusCode).toBe(404);
    expect((await s.del("1 OR 1=1", MAINTAINER)).statusCode).toBe(400);
    expect((await s.list(MAINTAINER)).json().pledges).toEqual([]);
  });

  it("fails closed when the maintainer cannot be read", async () => {
    const s = setup({ maintainer: null });
    expect((await s.list(MAINTAINER)).statusCode).toBe(503);
  });

  it.each([
    ["no consent", { ...good, consent: false }],
    ["bad email", { ...good, email: "nope" }],
    ["zero", { ...good, amountUsd: 0 }],
    ["fraction", { ...good, amountUsd: 1.5 }],
    ["huge", { ...good, amountUsd: 1e12 }],
    ["string amount", { ...good, amountUsd: "500" }],
    ["long name", { ...good, name: "a".repeat(101) }],
    ["long note", { ...good, note: "a".repeat(1001) }],
    ["bidi override", { ...good, name: "a‮b" }],
    ["extra field (no card data)", { ...good, card: "4111111111111111" }],
  ])("refuses %s without echoing input", async (_n, body) => {
    const s = setup();
    const r = await s.post(body);
    expect(r.statusCode).toBe(400);
    expect(r.body).not.toContain("4111");
    expect(r.body).not.toContain("aaaa");
  });

  it("limits body size", async () => {
    expect((await setup().post({ ...good, note: "a".repeat(20_000) })).statusCode).toBe(413);
  });

  it("limits per address, and caps the register", async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) expect((await s.post(good)).statusCode).toBe(201);
    const r = await s.post(good);
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect((await s.post(good, "5.6.7.8")).statusCode).toBe(201);

    const full = setup({ maxRows: 1 });
    expect((await full.post(good)).statusCode).toBe(201);
    expect((await full.post(good)).statusCode).toBe(503);
  });
});
