import { describe, expect, it } from "vitest";
import {
  certDetail,
  checklistComplete,
  deskChecklist,
  etaParts,
  gasDetail,
  secondsToEligible,
  type ChecklistInput,
} from "./checklist";
import { parseBody, parseInline } from "./markup";

const U = 1_000_000n; // 1 USDT (6 decimals)
const DAY = 86_400;
const WEEK = 7 * DAY;
const NOW = 1_800_000_000;

const fresh: ChecklistInput = {
  address: "0x7099797051812dc3a010c7d01b50e0d17dc79c8",
  payments: 0,
  hasWords: false,
  certified: false,
  approved: true,
  canAddMembers: false,
  backing: 0n,
  twab: 0n,
  floor: 0n,
  twabWindow: WEEK,
  lastEvaluatedAt: 0,
  now: NOW,
  ratesPosted: false,
  inviteShared: false,
  memberCount: 0,
};
const status = (i: ChecklistInput) => Object.fromEntries(deskChecklist(i).map((s) => [s.id, s.status]));

describe("desk checklist", () => {
  it("a brand-new desk: only the account is done; certify and member are locked", () => {
    expect(status(fresh)).toEqual({
      account: "done",
      gas: "todo",
      words: "todo",
      backing: "todo",
      certified: "locked",
      rates: "todo",
      invite: "todo",
      member: "locked",
    });
  });

  it("no account on this device: nothing is done", () => {
    expect(status({ ...fresh, address: null }).account).toBe("todo");
  });

  it("gas: done once the network-fee balance covers a payment, certified or not", () => {
    expect(status({ ...fresh, payments: 1 }).gas).toBe("done");
    expect(status({ ...fresh, certified: true }).gas).toBe("todo");
    expect(status({ ...fresh, payments: undefined }).gas).toBe("todo");
    expect(gasDetail({ payments: 0 })).toEqual({ kind: "short", payments: 0 });
  });

  it("deposited, day 1 of 7: backing done, certification waiting with a countdown", () => {
    const i = { ...fresh, payments: 100, backing: 50_000n * U, floor: 10_000n * U, twab: (50_000n * U) / 7n };
    expect(status(i)).toMatchObject({ gas: "done", backing: "done", certified: "waiting", member: "locked" });
    const c = certDetail(i);
    expect(c.kind).toBe("waiting");
    // the average climbs 50k/7 per day: (10k − 50k/7) / (50k/7) ≈ 0.4 day left
    if (c.kind === "waiting") expect(Math.abs(c.secondsLeft - 0.4 * DAY)).toBeLessThan(2);
  });

  it("backing below the floor: waiting never gets there, so say so", () => {
    const i = { ...fresh, backing: 5_000n * U, floor: 10_000n * U, twab: 5_000n * U };
    expect(certDetail(i)).toEqual({ kind: "short", floor: 10_000n * U });
    expect(status(i).certified).toBe("todo");
  });

  it("average reached the floor: ready to evaluate", () => {
    const i = { ...fresh, backing: 50_000n * U, floor: 10_000n * U, twab: 10_000n * U };
    expect(certDetail(i)).toEqual({ kind: "ready" });
    expect(status(i).certified).toBe("todo");
  });

  it("average reached the floor but the business is not checked yet: waiting, nothing to tap", () => {
    const i = { ...fresh, approved: false, backing: 50_000n * U, floor: 10_000n * U, twab: 10_000n * U };
    expect(certDetail(i)).toEqual({ kind: "notApproved" });
    expect(status(i).certified).toBe("waiting");
  });

  it("before certification the first member opens with USDT and network fees in place", () => {
    expect(status({ ...fresh, canAddMembers: true })).toMatchObject({ certified: "locked", member: "todo" });
  });

  it("eligible but evaluated 10h ago: cooldown countdown to the next evaluation", () => {
    const i = { ...fresh, backing: 50_000n * U, floor: 10_000n * U, twab: 20_000n * U, lastEvaluatedAt: NOW - 10 * 3600 };
    expect(certDetail(i)).toEqual({ kind: "cooldown", secondsLeft: 14 * 3600 });
    expect(status(i).certified).toBe("waiting");
  });

  it("the later of TWAB eta and cooldown wins", () => {
    // eta ≈ 0.4 day, cooldown 23h left → cooldown
    const i = { ...fresh, backing: 50_000n * U, floor: 10_000n * U, twab: (50_000n * U) / 7n, lastEvaluatedAt: NOW - 3600 };
    expect(certDetail(i).kind).toBe("cooldown");
    // cooldown nearly over, eta still 0.4 day → waiting
    expect(certDetail({ ...i, lastEvaluatedAt: NOW - 23 * 3600 }).kind).toBe("waiting");
  });

  it("certified desk: rates, invite and first member remain until done", () => {
    const i = { ...fresh, certified: true, payments: 100, backing: 50_000n * U };
    expect(status(i)).toMatchObject({ certified: "done", gas: "done", rates: "todo", invite: "todo", member: "todo" });
    expect(checklistComplete(deskChecklist(i))).toBe(false);
  });

  it("an approved member implies the invite went out; everything done → complete", () => {
    const i = { ...fresh, hasWords: true, certified: true, payments: 100, backing: 50_000n * U, ratesPosted: true, memberCount: 1 };
    expect(status(i).invite).toBe("done");
    expect(checklistComplete(deskChecklist(i))).toBe(true);
  });

  it("invite shared but nobody approved yet", () => {
    const i = { ...fresh, certified: true, payments: 100, backing: 50_000n * U, ratesPosted: true, inviteShared: true };
    expect(status(i)).toMatchObject({ invite: "done", member: "todo" });
  });
});

describe("secondsToEligible", () => {
  it("is bounded by one window and is 0 once reached", () => {
    expect(secondsToEligible(0n, 10n, 10n, WEEK)).toBe(WEEK);
    expect(secondsToEligible(0n, 10n, 1000n, WEEK)).toBe(Math.ceil(WEEK / 100));
    expect(secondsToEligible(10n, 10n, 10n, WEEK)).toBe(0);
    expect(secondsToEligible(0n, 10n, 0n, WEEK)).toBeNull();
  });
});

describe("formatting", () => {
  it("etaParts splits seconds", () => {
    expect(etaParts(2 * DAY + 5 * 3600 + 10)).toEqual({ days: 2, hours: 5, minutes: 1 });
    expect(etaParts(-5)).toEqual({ days: 0, hours: 0, minutes: 0 });
  });
});

describe("help markup", () => {
  it("parses paragraphs, steps, bullets and bold", () => {
    const blocks = parseBody("Intro **bold** end.\n\n1. **One.** first\n2. second\n\n- a\n- b\nAfter.");
    expect(blocks).toEqual([
      { kind: "p", parts: [{ text: "Intro ", bold: false }, { text: "bold", bold: true }, { text: " end.", bold: false }] },
      { kind: "ol", items: [[{ text: "One.", bold: true }, { text: " first", bold: false }], [{ text: "second", bold: false }]] },
      { kind: "ul", items: [[{ text: "a", bold: false }], [{ text: "b", bold: false }]] },
      { kind: "p", parts: [{ text: "After.", bold: false }] },
    ]);
  });
  it("never turns markup into HTML: tags stay text, unbalanced ** stays literal", () => {
    expect(parseInline("<img src=x onerror=alert(1)>")).toEqual([{ text: "<img src=x onerror=alert(1)>", bold: false }]);
    expect(parseInline("a **b")).toEqual([{ text: "a ", bold: false }, { text: "**b", bold: false }]);
  });
});

