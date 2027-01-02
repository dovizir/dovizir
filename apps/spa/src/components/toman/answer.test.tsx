// What silence does, as each side of a deal reads it: on the first screen
// before and after a sign-in, beside a part, and once the time has passed.
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const asked: { enabled?: unknown; queryKey: unknown[] }[] = [];
const answers: Record<string, unknown> = {}; // what the server says, by the last word of the query key
const wallet = { write: vi.fn(), sign: vi.fn() };
vi.mock("wagmi", async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ address: ME, isConnected: true }),
  useConfig: () => ({}),
  usePublicClient: () => ({ waitForTransactionReceipt: async () => ({ status: "success" }) }),
  useWriteContract: () => ({ writeContractAsync: wallet.write }),
  useSignTypedData: () => ({ signTypedDataAsync: wallet.sign }),
}));
vi.mock("@/lib/connected", () => ({ whenConnected: async () => {} }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string, v?: object) => (v ? `${k} ${JSON.stringify(v)}` : k), useLocale: () => "en" }));
vi.mock("@tanstack/react-query", async (orig) => ({
  ...(await orig<object>()),
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
  useQuery: (o: { enabled?: unknown; queryKey: unknown[] }) => (asked.push(o), { data: o.enabled === false ? undefined : answers[String(o.queryKey.at(-1))] }),
}));
import { AwaitingAnswers, BeforeFunding, NotReceived, ReleaseNow, SilenceNote } from "@/components/toman/answer";
import { clearRampSession, onRampSession, setRampSession } from "@/lib/ramp-session";
import { useNotReceived, type Silence } from "@/lib/toman/api";

const NOW = Math.floor(Date.now() / 1000);
const html = (x: ReactNode) => renderToString(createElement(MemoryRouter, null, x)).replaceAll("&quot;", '"').replaceAll("<!-- -->", "");
const ids = (h: string) => [...h.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]);
/** The queries the last render switched on. */
const on = () => asked.filter((q) => q.enabled).map((q) => q.queryKey.at(-1));
const signedIn = (left = 1800) => setRampSession({ party: ME, token: "t", exp: NOW + left });
const row = (o: object = {}) => ({ dealId: "7", partId: 1, usdt: "10000000", toman: "100000000", flow: 3, ref: "o1", as: "customer", reason: null, hasReceipt: true, sentBack: false, releaseAt: NOW + 86_400, onSilence: "release", paused: false, ...o });

beforeEach(() => {
  asked.length = 0;
  for (const k of Object.keys(answers)) delete answers[k];
  clearRampSession(); // what a fresh start, a reload or a new tab is: the session lives in memory only
  wallet.write.mockReset();
  wallet.sign.mockReset();
});

describe("the first screen", () => {
  it("just opened, not signed in: asks only how many wait, and shows a card that signs in on tap", () => {
    answers.waiting = { count: 2, releaseAt: NOW + 86_400 };
    const h = html(createElement(AwaitingAnswers));
    expect(on()).toEqual(["waiting"]);
    expect(ids(h)).toEqual(["answers-waiting", "answers-sign-in"]);
    expect(h).toContain('waitingN {"n":2}');
    expect(h).toContain("waitingFirst {"); // the first of them, and its exact time
    answers.waiting = { count: 1, releaseAt: NOW + 86_400 };
    expect(html(createElement(AwaitingAnswers))).toContain("meRelease {");
    answers.waiting = { count: 1, releaseAt: NOW - 1 };
    expect(html(createElement(AwaitingAnswers))).toContain("passed");
  });

  it("nothing waits, or no answer from the server yet: nothing is shown", () => {
    expect(html(createElement(AwaitingAnswers))).toBe("");
    answers.waiting = { count: 0, releaseAt: null };
    expect(html(createElement(AwaitingAnswers))).toBe("");
  });

  it("signed in: the list itself, and the count again once the session has ended", () => {
    signedIn();
    answers.waiting = { count: 1, releaseAt: NOW };
    answers.answers = { waiting: [row()], owned: [], mine: { usually: null, streak: 0 } };
    const h = html(createElement(AwaitingAnswers));
    expect(on()).toEqual(["answers"]);
    expect(ids(h)).toEqual(["awaiting-answer", "silence-note", "awaiting-open", "not-received"]);
    asked.length = 0;
    signedIn(59);
    html(createElement(AwaitingAnswers));
    expect(on()).toEqual(["waiting"]);
  });

  it("hears of a sign-in that something else on the screen made", () => {
    const heard = vi.fn();
    const stop = onRampSession(heard);
    signedIn();
    clearRampSession();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    signedIn();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("a sarraf also sees what its representatives leave open, and can say \"not received\" itself", () => {
    signedIn();
    answers.answers = { waiting: [], owned: [{ ...row({ dealId: "8", as: "sarraf" }), representative: "corner-shop" }], mine: { usually: null, streak: 0 } };
    const h = html(createElement(AwaitingAnswers));
    expect(ids(h)).toEqual(["owned-answer", "silence-note", "owned-open", "not-received"]);
    expect(h).toContain('data-says="ownerRelease"');
    expect(h).toContain("@corner-shop");
    expect(h).toContain("/desk/judge?deal=8&amp;part=1");
  });
});

describe("beside a part", () => {
  const says = (s: Partial<Silence>, who: { mine?: boolean; owner?: boolean }) =>
    /data-says="(\w+)"/.exec(html(createElement(SilenceNote, { silence: { releaseAt: NOW + 86_400, onSilence: "release", paused: false, ...s }, mine: false, ...who })))?.[1];

  it("says to each side what silence does, until when, and what still counts after it", () => {
    const sides = [{ mine: true }, { owner: true }, {}];
    const line = (s: Partial<Silence>) => sides.map((w) => says(s, w));
    expect(line({})).toEqual(["meRelease", "ownerRelease", "otherRelease"]);
    expect(line({ onSilence: "dispute" })).toEqual(["meDispute", "ownerDispute", "otherDispute"]); // cash, or a receipt or number is missing
    expect(line({ releaseAt: NOW - 1 })).toEqual(["passed", "passed", "otherPassed"]);
    expect(line({ releaseAt: NOW - 1, paused: true })).toEqual(["meRelease", "ownerRelease", "otherRelease"]); // the time stands still
    expect(line({ releaseAt: NOW - 1, counted: true })).toEqual(["counted", "counted", "otherCounted"]); // other parts keep the hawala in escrow
  });

  it("\"release now\" only once the time has passed and silence releases", () => {
    const shown = (s: Partial<Silence>, parts = [{ dealId: "7", partId: 1 }]) => ids(html(createElement(ReleaseNow, { silence: { releaseAt: NOW - 1, onSilence: "release", paused: false, ...s }, parts }))).includes("release-now");
    expect(shown({})).toBe(true);
    expect(shown({ releaseAt: NOW + 60 })).toBe(false);
    expect(shown({ onSilence: "dispute" })).toBe(false);
    expect(shown({ paused: true })).toBe(false);
    expect(shown({ counted: true })).toBe(false);
    expect(shown({}, [])).toBe(false);
    expect(html(createElement(ReleaseNow, { silence: null, parts: [{ dealId: "7", partId: 1 }] }))).toBe("");
  });

  it("before hawala goes into escrow: a seller's text, and the one of a sarraf whose representative answers", () => {
    expect(html(createElement(BeforeFunding))).toContain("sellerBefore");
    expect(html(createElement(BeforeFunding, { owner: true }))).toContain("ownerBefore");
    expect(html(createElement(NotReceived, { parts: [] }))).toBe("");
  });
});

describe("\"not received\"", () => {
  /** The function a screen gets from the hook. */
  const answer = (signs?: boolean) => {
    let f!: ReturnType<typeof useNotReceived>;
    renderToString(createElement(() => ((f = useNotReceived(signs)), null)));
    return f;
  };

  it("a step that cannot be paid for: the receiver signs the same answer, the sarraf whose hawala it is does not", async () => {
    wallet.write.mockRejectedValue(new Error("tank empty"));
    wallet.sign.mockRejectedValue(new Error("asked to sign"));
    await expect(answer()("7", 1, 1)).rejects.toThrow("asked to sign");
    expect(wallet.write.mock.calls[0][0]).toMatchObject({ functionName: "dispute", args: [7n, 1n, 1, expect.any(String)] });
    wallet.sign.mockClear();
    await expect(answer(false)("7", 1, 1)).rejects.toThrow("tank empty");
    expect(wallet.sign).not.toHaveBeenCalled();
  });
});
