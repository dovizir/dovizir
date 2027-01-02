// The service worker's push routing map and rendering (public/push-sw.js is a
// classic script; it is evaluated here exactly as shipped).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { MAINTAINER_PUSH_KEYS, PUSH_STRING_KEYS, b64urlToBytes } from "./push";

const SRC = readFileSync(join(__dirname, "../../public/push-sw.js"), "utf8");
const en = JSON.parse(readFileSync(join(__dirname, "../messages/en.json"), "utf8"));
const fa = JSON.parse(readFileSync(join(__dirname, "../messages/fa.json"), "utf8"));

type Api = {
  routeFor: (d: unknown) => string;
  render: (d: unknown, s: unknown) => { title: string; body: string; dir: string; lang: string; tag: string; url: string; urgent: boolean };
  KEYS: Record<string, string>;
};

function load(extra: Record<string, unknown> = {}) {
  const self: Record<string, unknown> = { location: { origin: "https://app.dovizir.com" }, ...extra };
  vm.runInNewContext(SRC, { self, URL, Promise });
  return { api: self.DovizirPush as Api, self };
}

const stored = (locale: "en" | "fa", cat: typeof en) => ({ locale, dir: locale === "fa" ? "rtl" : "ltr", n: cat.v1push.n });
const ID = "6f1c2a9e-1b2c-4d5e-8f90-123456789abc";

describe("push routing map", () => {
  const { api } = load();
  it.each([
    [{ t: "desk-rfq", id: ID }, "/desk/rfq"],
    [{ t: "desk-accepted", id: ID }, "/desk/orders"],
    [{ t: "desk-receipt", id: ID }, "/desk/orders"],
    [{ t: "desk-iou", id: ID }, "/desk/orders"],
    [{ t: "desk-rejected", id: ID }, "/desk/orders"],
    [{ t: "desk-join" }, "/desk/members"],
    [{ t: "quote", id: ID }, `/orders/rfq/${ID}`],
    [{ t: "quote" }, "/orders"],
    [{ t: "bank", id: ID }, `/orders/${ID}`],
    [{ t: "settled", id: ID }, `/orders/${ID}`],
    [{ t: "rejected", id: ID }, `/orders/${ID}`],
    [{ t: "settled" }, "/orders"],
    [{ t: "joined" }, "/"],
    [{ t: "recovery" }, "/recovery#cancel-recovery"],
    [{ t: "recovery-contacts" }, "/recovery#dovizir"],
    [{ t: "toman-answer", id: "7-0", at: 1_800_000_000 }, "/toman-dispute?deal=7&part=0"],
    [{ t: "toman-answer-dispute", id: "12-3" }, "/toman-dispute?deal=12&part=3"],
    [{ t: "toman-answer-owner", id: "12-3" }, "/desk/judge?deal=12&part=3"],
    [{ t: "toman-answer-owner" }, "/desk/judge"],
    [{ t: "toman-counted", id: "12-3" }, "/toman-dispute?deal=12&part=3"],
    [{ t: "toman-released", id: "7-x" }, "/toman-dispute"],
    [{ t: "something-new" }, "/"],
    [null, "/"],
  ])("%j → %s", (data, route) => {
    expect(api.routeFor(data)).toBe(route);
  });

  it("sends the maintainer's alerts to the maintainer app, in its own words", () => {
    const stored = { locale: "en", dir: "ltr", n: { ...en.v1push.n, maintainerUrgent: en.maintainer.push.maintainerUrgent, maintainerDaily: en.maintainer.push.maintainerDaily } };
    for (const [t, key, urgent] of [["maintainer-urgent", "maintainerUrgent", true], ["maintainer-daily", "maintainerDaily", false]] as const) {
      expect(api.routeFor({ t })).toBe("/maintainer");
      expect(MAINTAINER_PUSH_KEYS).toContain(key);
      expect(api.render({ t }, stored)).toMatchObject({ title: en.maintainer.push[key].title, urgent, tag: key });
    }
    expect(api.render({ t: "maintainer-urgent" }, null).title).toBe(fa.maintainer.push.maintainerUrgent.title);
  });

  it("never lets an id escape the route", () => {
    for (const id of ["../admin", "//evil.com", "x?y=1", "a/b", "https://evil.com", "x".repeat(81), 42])
      expect(api.routeFor({ t: "settled", id })).toBe("/orders");
  });

  it("covers every type the indexer sends, with a catalogue entry for each", () => {
    const indexerSrc = readFileSync(join(__dirname, "../../../../services/indexer/src/push.ts"), "utf8");
    const block = indexerSrc.match(/PUSH_TYPES = \[([\s\S]*?)\] as const/)![1];
    const types = [...block.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
    expect(types.length).toBeGreaterThan(10);
    expect(Object.keys(api.KEYS).sort()).toEqual([...types].sort());
    const catalogue = Object.keys(en.v1push.n).sort();
    expect([...PUSH_STRING_KEYS].sort()).toEqual(catalogue);
    for (const k of Object.values(api.KEYS)) expect(catalogue).toContain(k);
  });
});

describe("push rendering", () => {
  const { api } = load();
  it("uses the stored locale's strings and direction", () => {
    const n = api.render({ t: "settled", id: ID }, stored("fa", fa));
    expect(n.title).toBe(fa.v1push.n.settled.title);
    expect(n.body).toBe(fa.v1push.n.settled.body);
    expect([n.dir, n.lang, n.tag, n.url]).toEqual(["rtl", "fa", `settled:${ID}`, `/orders/${ID}`]);
    const e = api.render({ t: "desk-iou", id: ID }, stored("en", en));
    expect([e.title, e.dir]).toEqual([en.v1push.n.deskSent.title, "ltr"]);
  });

  it("recovery is urgent and says to cancel, even with no stored strings (fa fallback)", () => {
    const n = api.render({ t: "recovery" }, null);
    expect(n.urgent).toBe(true);
    expect(n.title).toBe(fa.v1push.n.recovery.title);
    expect(n.body).toBe(fa.v1push.n.recovery.body);
    expect(api.render({ t: "recovery" }, stored("en", en)).body).toMatch(/cancel now/);
  });

  it("a toman reminder gives the exact release time in the person's own language, and stays on screen", () => {
    const at = 1_800_000_000;
    const o = { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" } as const;
    for (const [l, cat] of [["en", en], ["fa", fa]] as const) {
      const time = new Date(at * 1000).toLocaleString(l, o);
      const n = api.render({ t: "toman-answer", id: "7-0", at }, stored(l, cat));
      expect(n.body).toBe(cat.v1push.n.tomanAnswer.body.replace("{time}", time));
      expect(n.body).toContain(time);
      expect(n.urgent).toBe(true);
      // Strings stored by an older app: the built-in text, still with the time.
      expect(api.render({ t: "toman-answer-dispute", id: "7-0", at }, null).body).toContain(new Date(at * 1000).toLocaleString("fa", o));
    }
    expect(api.render({ t: "toman-answer", id: "7-0" }, stored("en", en)).body).not.toContain("{time}");
  });

  it("an unknown type shows the generic text", () => {
    expect(api.render({ t: "nope" }, stored("en", en)).body).toBe(en.v1push.n.generic.body);
    expect(api.render({}, null).title).toBe(fa.v1push.n.generic.title);
  });
});

describe("service worker events", () => {
  function sw(cache: unknown = null, windows: unknown[] = []) {
    const handlers: Record<string, (e: unknown) => void> = {};
    const showNotification = vi.fn(async () => {});
    const openWindow = vi.fn(async () => null);
    const { self } = load({
      addEventListener: (n: string, f: (e: unknown) => void) => (handlers[n] = f),
      registration: { showNotification },
      caches: { open: async () => ({ match: async () => (cache ? { json: async () => cache } : undefined) }) },
      clients: { matchAll: async () => windows, openWindow },
    });
    return { handlers, showNotification, openWindow, self };
  }

  it("push → a localized notification carrying only the route", async () => {
    const { handlers, showNotification } = sw(stored("en", en));
    let wait: Promise<unknown> = Promise.resolve();
    handlers.push({ data: { json: () => ({ t: "quote", id: ID }) }, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
    expect(showNotification).toHaveBeenCalledWith(en.v1push.n.quote.title, expect.objectContaining({
      body: en.v1push.n.quote.body, dir: "ltr", lang: "en", data: { url: `/orders/rfq/${ID}` },
    }));
  });

  it("recovery: stays until acted on, re-alerts on reminders, opens the cancel action", async () => {
    const { handlers, showNotification } = sw(stored("en", en));
    let wait: Promise<unknown> = Promise.resolve();
    handlers.push({ data: { json: () => ({ t: "recovery" }) }, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
    expect(showNotification).toHaveBeenCalledWith(en.v1push.n.recovery.title, expect.objectContaining({
      requireInteraction: true, renotify: true, tag: "recovery", data: { url: "/recovery#cancel-recovery" },
    }));
  });

  it.each([
    ["/maintainer", ["/orders/new", "/maintainer/controls", "/maintainer"], 1],
    ["/maintainer", ["/orders/new", "/maintainers", "/desk"], null],
    ["/orders", ["/maintainer/money", "/orders/new"], 1],
    ["/orders", ["/maintainer"], null],
  ])("a click on %s with %j open uses window %s", async (url, open, expected) => {
    const windows = open.map((path) => {
      const w = { url: `https://app.dovizir.com${path}`, navigate: vi.fn(async () => null), focus: vi.fn() };
      w.focus.mockResolvedValue(w);
      return w;
    });
    const { handlers, openWindow } = sw(null, windows);
    let wait: Promise<unknown> = Promise.resolve();
    handlers.notificationclick({ notification: { close: () => {}, data: { url } }, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
    expect(windows.map((w) => w.navigate.mock.calls.length)).toEqual(windows.map((_, i) => (i === expected ? 1 : 0)));
    expect(windows.map((w) => w.focus.mock.calls.length)).toEqual(windows.map((_, i) => (i === expected ? 1 : 0)));
    expect(openWindow).toHaveBeenCalledTimes(expected === null ? 1 : 0);
  });

  it("a garbled payload still shows something (generic)", async () => {
    const { handlers, showNotification } = sw();
    let wait: Promise<unknown> = Promise.resolve();
    handlers.push({ data: { json: () => { throw new Error("x"); } }, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
    expect(showNotification).toHaveBeenCalledWith(fa.v1push.n.generic.title, expect.anything());
  });

  it("notificationclick opens the same-origin route (never a foreign URL)", async () => {
    const { handlers, openWindow } = sw();
    for (const [url, expected] of [
      [`/orders/${ID}`, `https://app.dovizir.com/orders/${ID}`],
      ["//evil.com/x", "https://app.dovizir.com/"],
      ["https://evil.com", "https://app.dovizir.com/"],
      ["/\\evil.com", "https://app.dovizir.com/"],
      ["/\t/evil.com", "https://app.dovizir.com/"],
    ]) {
      let wait: Promise<unknown> = Promise.resolve();
      handlers.notificationclick({
        notification: { close: () => {}, data: { url } },
        waitUntil: (p: Promise<unknown>) => (wait = p),
      });
      await wait;
      expect(openWindow).toHaveBeenLastCalledWith(expected);
    }
  });
});

describe("b64urlToBytes", () => {
  it("decodes an unpadded base64url VAPID key", () => {
    const bytes = new Uint8Array(65).map((_, i) => (i * 37) % 256);
    const s = Buffer.from(bytes).toString("base64url");
    expect([...b64urlToBytes(s)]).toEqual([...bytes]);
  });
});
