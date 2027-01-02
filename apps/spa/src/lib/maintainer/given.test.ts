/** What a sarraf wrote about itself, in front of the person who decides about it. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import type { BusinessDetails, BusinessDetailsReply } from "@dovizir/sdk";
import { GivenView } from "@/components/maintainer/inbox/given";
import { locales } from "@/i18n/config";
import { messagesFor } from "@/i18n/messages";
import { clearRampSession, setRampSession } from "@/lib/ramp-session";
import { BusinessError } from "@/lib/v1d/business";
import { businessCall } from "@/lib/v1d/use-business";
import { NOW } from "./decisions.fixture";
import { askProblem, versionNamed } from "./given";

const DETAILS: BusinessDetails = { name: "صرافی نمونه", address: "تهران، خیابان فردوسی، پلاک ۱۲", phone: "+982188123456", since: 2016, website: "https://bahar.example/rates", telegram: "bahar_rates", instagram: "bahar.rates" };
const reply = (x: Partial<BusinessDetailsReply> = {}): BusinessDetailsReply =>
  ({ details: DETAILS, version: 1, changedAt: NOW, state: "checking", request: null, approvedAt: null, mark: "s-0123456789ab", history: [], ...x });
const show = (r: BusinessDetailsReply, about: number | null = r.version, rest: { late?: boolean; next?: string } = {}, locale: (typeof locales)[number] = "en") =>
  renderToStaticMarkup(createElement(IntlProvider, { locale, messages: messagesFor(locale), timeZone: "UTC", onError: (e) => { throw e; }, children: createElement(MemoryRouter, null, createElement(GivenView, { r, about, ...rest })) }));

it("a check names its version, or none", () => {
  expect(["details-3", "", "details-", "details-3x", "x-details-3"].map(versionNamed)).toEqual([3, null, null, null, null]);
});

it.each(locales)("has every sentence (%s)", (locale) => {
  const old = { version: 1, at: NOW - 9, deleted: false, details: DETAILS };
  const many = Array.from({ length: 30 }, (_, i) => ({ version: i + 1, at: NOW, deleted: i % 2 === 1, details: i % 2 ? null : DETAILS }));
  for (const html of [
    show(reply({ version: 2, request: "x", history: [old] }), 2, {}, locale), show(reply({ version: 2 }), 1, {}, locale), show(reply({ version: 2 }), 1, { next: "/x" }, locale),
    show(reply({ version: 2 }), 1, { late: true }, locale), show(reply({ version: 2, details: null }), 1, {}, locale), show(reply({ version: 2, details: null }), 2, {}, locale),
    show(reply({ version: 0, details: null, changedAt: null }), 0, {}, locale), show(reply({ version: 31, history: many }), 31, {}, locale),
  ]) expect(html).not.toMatch(/maintainer\.|business\.|[{}]/);
});

describe("a stranger's words", () => {
  it("are plain text in their own direction, and not endless", () => {
    const html = show(reply({ details: { ...DETAILS, name: '<img src=x onerror="alert(1)">\u202Eabc', address: "x".repeat(5_000) }, request: "\u202Ey" }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("\u202E");
    expect(html).toMatch(/<bdi dir="auto">&lt;img/);
    expect(html).not.toContain("x".repeat(301));
  });
  it("show a page's real host next to its link, and make no link of anything else", () => {
    const html = show(reply());
    expect(html).toMatch(/<span[^>]*>bahar\.example<\/span>\/rates</);
    for (const href of ["https://bahar.example/rates", "https://t.me/s/bahar_rates", "https://www.instagram.com/bahar.rates/"])
      expect(html).toContain(`<a href="${href}" target="_blank" rel="noopener noreferrer"`);
    const bad = show(reply({ details: { ...DETAILS, website: "javascript:alert(1)", telegram: "../evil?x", instagram: "a/../b" } }));
    expect(bad).not.toContain("<a ");
  });
});

describe("another version than the one checked", () => {
  it("is announced, with the new details and the way to its own check", () => {
    const new2 = reply({ version: 2, details: { ...DETAILS, phone: "+982188000000" }, history: [{ version: 1, at: NOW - 9, deleted: false, details: DETAILS }, { version: 2, at: NOW, deleted: false, details: null }] });
    const html = show(new2, 1, { next: "/maintainer/decision/x" });
    expect(html).toContain('data-testid="given-changed"');
    expect(html).toContain("+982188000000");
    expect(html).toContain('href="/maintainer/decision/x"');
    expect(html).toMatch(/Earlier versions \(1\)/);
    expect(html.match(/different from now/g)).toHaveLength(1); // only the phone
    expect(show(new2, 2)).not.toContain("given-changed");
    expect(show(new2, null)).not.toContain("given-changed");
  });
  it("is what a refused request for a change says", () => {
    expect(askProblem(new BusinessError(409, "the details have changed"))).toBe("changed");
    expect(askProblem(new BusinessError(409, "an equal or newer request is already stored"))).toBe("other");
    expect(askProblem(new BusinessError(401, "stale signature"))).toBe("clock");
    expect(askProblem(new Error("declined"))).toBe("other");
  });
});

it("the note of what was on the screen carries the read session", async () => {
  const fetched = vi.fn(async (_url: string, _o: RequestInit) => new Response(JSON.stringify(reply())));
  vi.stubGlobal("fetch", fetched);
  setRampSession({ party: "0x1", token: "the-session", exp: NOW * 2 });
  await businessCall("/seen", { sarraf: "0x2", version: 1 });
  expect(fetched.mock.calls[0]![1]).toMatchObject({ method: "POST", headers: { authorization: "Bearer the-session", "content-type": "application/json" } });
  clearRampSession();
  vi.unstubAllGlobals();
});
