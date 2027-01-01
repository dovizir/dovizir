import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAINTAINER_DECISION_KINDS } from "@dovizir/sdk";
import { problemOf } from "./api";
import { canAcknowledge, canSign, digits, evidenceLink, isConsistent, plainText, rolesOf, sortDecisions, timeLeft, visibleTo } from "./decisions";
import { DECISIONS, decision, NOW, SARRAF } from "./decisions.fixture";

const M = "0xAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaa";
const B = "0xBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbb";
const ZERO = `0x${"0".repeat(40)}`;

describe("who sees and signs what", () => {
  const maintainer = rolesOf(M, { maintainer: M.toLowerCase(), approver: B });
  const approver = rolesOf(B.toLowerCase(), { maintainer: M, approver: B });

  it("gives each role only its own buttons", () => {
    for (const kind of MAINTAINER_DECISION_KINDS) {
      const business = kind.startsWith("business");
      expect(canSign(maintainer, kind)).toBe(!business);
      expect(canSign(approver, kind)).toBe(business);
      expect(canAcknowledge(approver, kind)).toBe(business);
    }
  });
  it("shows the approver business checks only, whatever the server sends", () => {
    expect(new Set(visibleTo(approver, DECISIONS).map((d) => d.kind))).toEqual(new Set(["business-check", "business-recheck"]));
    expect(visibleTo(maintainer, DECISIONS)).toHaveLength(DECISIONS.length);
  });
  it("gives a stranger nothing, and nobody the zero address's role", () => {
    const r = rolesOf(SARRAF, { maintainer: M, approver: B });
    expect(visibleTo(r, DECISIONS)).toEqual([]);
    expect(rolesOf(ZERO, { maintainer: M, approver: ZERO }).approver).toBe(false);
  });
  it("lets the maintainer stop a business alert, but not approve, while no approver is named", () => {
    const r = rolesOf(M, { maintainer: M, approver: ZERO });
    expect(canAcknowledge(r, "business-check")).toBe(true);
    expect(canSign(r, "business-check")).toBe(false);
    expect(canAcknowledge(maintainer, "business-check")).toBe(false);
  });
  it("one account can hold both roles", () => {
    const r = rolesOf(M, { maintainer: M, approver: M });
    expect(MAINTAINER_DECISION_KINDS.every((k) => canSign(r, k))).toBe(true);
  });
});

describe("order of the list", () => {
  it("is urgent first, then the nearest deadline, then the oldest", () => {
    const list = [
      decision("health", null, "routine-none"),
      decision("health", null, "routine-soon", { dueAt: NOW + 10 }),
      decision("health", null, "urgent-none-new", { urgency: "urgent", openedAt: NOW }),
      decision("health", null, "urgent-none-old", { urgency: "urgent", openedAt: NOW - 9 }),
      decision("health", null, "urgent-late", { urgency: "urgent", dueAt: NOW + 99 }),
      decision("health", null, "urgent-soon", { urgency: "urgent", dueAt: NOW + 9 }),
    ];
    const before = list.map((d) => d.ref);
    expect(sortDecisions(list).map((d) => d.ref)).toEqual(["urgent-soon", "urgent-late", "urgent-none-old", "urgent-none-new", "routine-soon", "routine-none"]);
    expect(list.map((d) => d.ref)).toEqual(before); // the cached reply is not touched
  });
  it("puts the business checks last, those with most in the pool first", () => {
    const check = (ref: string, backing?: string) => decision("business-check", SARRAF, ref, { openedAt: NOW - 99, facts: backing ? { backing } : {} });
    const list = [check("details-1", "1000000"), check("details-2"), check("details-3", "200000000000"), decision("health", null, "other", { openedAt: NOW })];
    expect(sortDecisions(list).map((d) => d.ref)).toEqual(["other", "details-3", "details-1", "details-2"]);
  });
  it("says how long is left", () => {
    expect(timeLeft(NOW + 3 * 86_400, NOW)).toEqual({ key: "days", n: 3 });
    expect(timeLeft(NOW + 30 * 3_600, NOW)).toEqual({ key: "hours", n: 30 });
    expect(timeLeft(NOW + 60, NOW).key).toBe("soon");
    expect(timeLeft(NOW, NOW).key).toBe("over");
  });
});

describe("text and links from outside", () => {
  it("opens https only", () => {
    expect(evidenceLink("https://t.me/s/x")).toEqual({ href: "https://t.me/s/x", host: "t.me", path: "/s/x" });
    expect(evidenceLink("https://bahar.example:8443/")).toMatchObject({ host: "bahar.example:8443", path: "" });
    expect(evidenceLink("https://صرافی.example/")?.host).toMatch(/^xn--/); // a look-alike name shows what it really is
    for (const bad of ["http://a.com", "javascript:alert(1)", "data:text/html,x", "https://user:pw@a.com", "//a.com", "", undefined])
      expect(evidenceLink(bad)).toBeNull();
  });
  it("drops control and direction characters, keeps Persian's half-space, and cuts", () => {
    expect(plainText("a\u202Eb\u0000c")).toBe("a b c");
    expect(plainText("می\u200cشود")).toBe("می\u200cشود");
    expect(plainText("x".repeat(900))).toHaveLength(500);
    expect(plainText({ html: 1 })).toBe("");
  });
  it("reads only whole numbers from the server", () => {
    expect(digits("15")).toBe(15n);
    for (const bad of ["-1", "1.5", "0x10", "1e9", " 1", "", undefined]) expect(digits(bad)).toBeNull();
  });
  it("notices a decision whose id is about something else", () => {
    expect(DECISIONS.every(isConsistent)).toBe(true);
    expect(isConsistent({ ...DECISIONS[0], subject: B })).toBe(false);
  });
});

it("tells a missing session from a wrong account and a broken server", () => {
  expect([401, 403, 404, 500, 503].map(problemOf)).toEqual(["signin", "denied", "unreachable", "unreachable", "unreachable"]);
});

it("installs as its own app and leaves the main one alone", () => {
  const m = JSON.parse(readFileSync(join(__dirname, "../../../public/maintainer.webmanifest"), "utf8"));
  expect(m).toMatchObject({ id: "/maintainer", start_url: "/maintainer", scope: "/maintainer", display: "standalone" });
  expect(m.name).not.toBe("Dovizir");
  expect(readFileSync(join(__dirname, "../../../vite.config.ts"), "utf8")).toMatch(/name: "Dovizir",[\s\S]*start_url: "\/"/);
});
