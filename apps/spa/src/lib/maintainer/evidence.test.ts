/** What strangers' pages said, and the server's codes (also those this app has not heard of yet), on the screen. */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { describe, expect, it } from "vitest";
import type { MaintainerDecision, MaintainerEvidence } from "@dovizir/sdk";
import { Evidence } from "@/components/maintainer/inbox/evidence";
import { Subject, Title, Why } from "@/components/maintainer/inbox/words";
import { locales } from "@/i18n/config";
import { messagesFor } from "@/i18n/messages";
import { CHECKS, PAYERS, RULES, SERVICES, VERDICTS, verdictOf } from "./decisions";
import { decision, NOW, SARRAF } from "./decisions.fixture";

const render = (locale: (typeof locales)[number], node: ReactElement) =>
  renderToStaticMarkup(createElement(IntlProvider, { locale, messages: messagesFor(locale), timeZone: "UTC", onError: (e) => { throw e; }, children: node }));
const evidence = (...list: Partial<MaintainerEvidence>[]) =>
  createElement(Evidence, { d: decision("business-check", SARRAF, "", { evidence: list.map((e) => ({ check: "phone", verdict: "ok", found: "x", checkedAt: NOW, ...e }) as MaintainerEvidence) }) });
const suspicious = (ref: string) => decision("suspicious", SARRAF, ref, { facts: { windowS: "3600", holders: "1", amount: "5000000000" } });
const recheck = (facts: Record<string, string>) => decision("business-recheck", SARRAF, "", { facts: { approvedAt: String(NOW - 40 * 86_400), ...facts } });
const sent = decision("business-check", SARRAF, "details-1", { facts: { backing: "5000000", average: "0", minimum: "5000000000", changedAt: String(NOW) } });
const line = (d: MaintainerDecision) => createElement("p", null, createElement(Title, { d }), ": ", createElement(Subject, { d }), createElement(Why, { d }));

describe("words for the server's codes", () => {
  it.each(locales)("has one for every check, result, rule, balance and service (%s)", (locale) => {
    const m = messagesFor(locale).maintainer;
    const words = [
      ...CHECKS.map((c) => m.evidence.check[c]), ...VERDICTS.map((v) => m.evidence.verdict[v]), ...RULES.map((r) => m.rule[r]),
      ...PAYERS.map((p) => m.why.role[p]), ...SERVICES.map((s) => m.why.service[s]),
    ];
    expect(words.every((w) => typeof w === "string" && w.length > 1)).toBe(true);
    expect(new Set(words).size).toBe(words.length);
    // All of them on a page, with no message missing and none left unfilled.
    const html = render(locale, evidence(...CHECKS.flatMap((check) => VERDICTS.map((verdict) => ({ check, verdict })))));
    expect(html).not.toMatch(/maintainer\.|[{}]/);
    for (const d of [...RULES.map(suspicious), ...PAYERS.map((p) => decision("gas-low", SARRAF, p)), ...SERVICES.map((s) => decision("health", null, s)), recheck({}), recheck({ changedAt: "1", deleted: "0" }), recheck({ changedAt: "1", deleted: "1" }), sent])
      expect(render(locale, line(d))).not.toMatch(/maintainer\.|[{}]|redeem-burst|new-accounts|judge-refus|sponsored-gas/);
  });

  it("shows a code it does not know as it is, and never as a pass", () => {
    for (const verdict of ["unknown", "passed", "toString", "__proto__", undefined, null]) {
      expect(verdictOf({ verdict } as never)).toBe("unknown");
      const html = render("en", evidence({ check: "constructor", verdict: verdict as never, found: "" }));
      expect(html).toContain("constructor");
      expect(html).toContain("we couldn&#x27;t check this");
      expect(html).not.toContain("✓");
    }
    expect(render("en", createElement(Title, { d: suspicious("new-rule") }))).toMatch(/Unusual activity: <bdi[^>]*>new-rule</);
    for (const d of [suspicious("new-code"), decision("gas-low", SARRAF, "new-code"), decision("health", null, "new-code")]) expect(render("fa", line(d))).toContain("new-code");
    expect(render("fa", createElement(Title, { d: { ...suspicious(""), kind: "toString" } as unknown as MaintainerDecision }))).toMatch(/>toString</);
  });
});

it("never shows the fee reserve's address: a plain transfer to it is refused", () => {
  expect(render("en", line(decision("gas-low", SARRAF, "paymaster")))).not.toContain("0x");
  expect(render("en", line(decision("gas-low", SARRAF, "keeper")))).toContain("0x1111");
});

it("says why a business is checked: its backing is enough, or it sent its details", () => {
  const say = (d: MaintainerDecision) => render("en", createElement(Why, { d })).replace(/<[^>]+>/g, "");
  expect(say(decision("business-check", SARRAF, "", { facts: { backing: "6000000000", minimum: "5000000000" } }))).toMatch(/holds 6,000 USDT .* Only the check of its business is missing\./);
  expect(say(sent)).toMatch(/sent its business details on Jan 1, 2027.* holds 5 USDT, and a certification needs at least 5,000 USDT\./);
  expect(say(sent)).not.toMatch(/Only the check/);
});

it("says why a business is checked again: a year passed, or its details changed or went away", () => {
  const say = (facts: Record<string, string>) => render("en", line(recheck(facts))).replace(/<[^>]+>/g, "");
  expect(say({})).toMatch(/^Yearly check of a business: .* more than a year ago\./);
  const changed = say({ changedAt: String(NOW), deleted: "0" });
  expect(changed).toMatch(/^A business changed its details: .* it changed its details on Jan 1, 2027/);
  expect(changed).not.toMatch(/year/);
  expect(say({ changedAt: String(NOW), deleted: "1" })).toMatch(/it deleted its details on Jan 1, 2027/);
});

it("prints a time no clock reaches as a dash", () => {
  for (const at of [Number.NaN, 1e20]) expect(render("fa", evidence({ checkedAt: at }))).toContain("—");
  for (const v of ["9".repeat(30), "soon"]) expect(render("fa", line(decision("business-recheck", SARRAF, "", { facts: { approvedAt: v } })))).toContain("—");
  expect(render("fa", line(decision("health", null, "app", { facts: { since: "9".repeat(30) } })))).toContain("—");
});

it("counts in words where one is not many", () => {
  const say = (facts: Record<string, string>) => render("en", createElement(Why, { d: decision("suspicious", SARRAF, "redeem-burst", { facts: { amount: "48000000000", ...facts } }) })).replace(/<[^>]+>/g, "");
  expect(say({ windowS: "3600", holders: "1" })).toMatch(/^In one hour, 48,000 USDT was redeemed from this sarraf, all by one account\.$/);
  expect(say({ windowS: "7200", holders: "1200", sharePct: "61" })).toMatch(/^In 2 hours, .* by 1,200 accounts\. That is 61% of its backing\.$/);
});

it("says that nothing was collected only while there is something to decide", () => {
  const none = (closedAt: number | null) => render("en", createElement(Evidence, { d: decision("business-check", SARRAF, "", { closedAt }) }));
  expect(none(null)).toContain("Nothing has been collected yet");
  expect(none(NOW)).toBe("");
});

describe("text from strangers' pages", () => {
  it.each(["en", "fa"] as const)("is plain, left to right, and its address is text with a separate link (%s)", (locale) => {
    const html = render(locale, evidence({ found: '<img src=x onerror="alert(1)"> \u202Eabc', url: "https://bahar.example/rates?a=1" }));
    expect(html).not.toContain("<img");
    expect(html).toMatch(/<p dir="ltr" lang="en"[^>]*>&lt;img/);
    expect(html).not.toContain("\u202E");
    expect(html).toMatch(/<span[^>]*>bahar\.example<\/span>\/rates\?a=1<\/p>/);
    expect(html).toMatch(/<a href="https:\/\/bahar\.example\/rates\?a=1" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"/i);
  });
  it("has no link for an address that is not plain https", () => {
    for (const url of ["javascript:alert(1)", "http://bahar.example/", "https://a:b@bahar.example/"]) {
      const html = render("en", evidence({ url }));
      expect(html).not.toContain("<a ");
      expect(html).toContain(url.slice(0, 10));
    }
  });
});
