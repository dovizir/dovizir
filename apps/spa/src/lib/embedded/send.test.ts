import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OP_LIFETIME_S, OP_NONCE_KEY } from "@dovizir/sdk";
import { browserStore, fakeAccount, ME, network } from "./fake-network";

const ALI = [{ to: "0x00000000000000000000000000000000000000a1" }] as const;
const SARA = [{ to: "0x00000000000000000000000000000000000000a2" }] as const;
const MINUTE = 60_000;

let w: ReturnType<typeof network>;
let kept: ReturnType<typeof browserStore>;
let account: never;
const keys: unknown[] = [];
let page: { send: typeof import("./send"); ops: typeof import("./pending"); words: typeof import("./sponsor-message") };
/** A page is opened: a reload, or another tab. What the one before had in memory is gone. */
async function open() {
  vi.resetModules();
  page = { send: await import("./send"), ops: await import("./pending"), words: await import("./sponsor-message") };
  return page.send;
}
const start = (calls: readonly { to: string }[] = ALI) => page.send.sendFromAccount(account, calls as never);
/** Waits for it while the phone's clock runs on; the chain's stands still. */
async function until<T>(p: Promise<T>): Promise<T> {
  let over = false;
  p.then(() => (over = true), () => (over = true));
  while (!over) await vi.advanceTimersByTimeAsync(250);
  return p;
}
const pay = (calls?: readonly { to: string }[]) => until(start(calls));
const said = (p: Promise<unknown>) => p.then(() => "went through", (e: Error) => ((["unconfirmed", "ended", "tankEmpty", "earlier"] as const).find((k) => page.words.sponsorMessage(k) === e.message) ?? e.message));
/** Time passes on the phone and on the chain. */
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 20_000) {
    w.later(20n);
    await vi.advanceTimersByTimeAsync(20_000);
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  w = network();
  kept = browserStore();
  keys.length = 0;
  account = fakeAccount(w, keys);
  await open();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("sending from an account", () => {
  it("every operation has an end time and uses the one nonce key; nothing is left behind", async () => {
    expect(await pay()).toBe(w.ran[0].tx);
    expect(w.received[0].end).toBe(1_900_000_000n + OP_LIFETIME_S);
    expect(new Set(keys)).toEqual(new Set([OP_NONCE_KEY]));
    expect(page.ops.pendingOps(ME)).toEqual([]);
  });

  it("two sends at once go one after the other, with different nonces", async () => {
    await until(Promise.all([start(ALI), start(SARA)]));
    expect(w.ran.map((o) => o.nonce)).toEqual([4n, 5n]);
  });

  it("the self-paid copy of a refused operation has the same nonce, so only one can run", async () => {
    Object.assign(w, { coin: 1n, tank: false });
    await pay();
    expect(w.received.map((o) => [o.nonce, o.end !== null])).toEqual([[4n, true], [4n, false]]);
    expect(w.ran).toHaveLength(1);
  });

  it("says 'try again' only after the end time has passed on the chain", async () => {
    w.quick = false;
    let done = false;
    const sending = said(start()).finally(() => { done = true; });
    await vi.advanceTimersByTimeAsync(MINUTE);
    w.time += OP_LIFETIME_S;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(done).toBe(false);
    w.time += 1n;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await until(sending)).toBe("ended");
    expect(kept.m.size).toBe(0);
  });
});

describe("a lost answer", () => {
  it("is not a failure: the operation is followed by its hash, and sent only once", async () => {
    w.lose = 1;
    expect(await pay()).toBe(w.ran[0].tx);
    expect(w.received).toHaveLength(1);
  });

  // viem would send it up to three more times by itself, and report only the last refusal.
  it.each([
    ["the chain read failed", { code: -32603, message: "bundler guard: chain read failed, try again" }],
    ["too many pending", { code: -32005, message: "too many pending operations for this account (max 4)" }],
    ["rate limited", { code: -32005, message: "rate limited", status: 429 }],
  ])("is never hidden by a refusal of a repetition (%s)", async (_, no) => {
    Object.assign(w, { lose: 1, quick: false });
    w.guard = () => (w.received.length > 1 ? no : null);
    const first = said(start());
    await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_000); // time for a repetition
    w.include();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await until(first)).toBe("went through");
    expect(w.ran).toHaveLength(1);
  });

  it("a refusal is one: nothing is remembered, and it can be sent again at once", async () => {
    w.guard = () => ({ code: -32005, message: "rate limited", status: 429 });
    expect(await until(said(start()))).toMatch(/HTTP request failed/);
    expect(kept.m.size).toBe(0);
    w.guard = null;
    await pay();
    expect(w.ran).toHaveLength(1);
  });
});

describe("the page is closed while a payment is on its way", () => {
  const closeWhileWaiting = async () => {
    w.quick = false;
    void start().catch(() => {});
    await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
    await open();
  };

  it("the same payment again is that one, not a second one", async () => {
    await closeWhileWaiting();
    const again = start();
    await vi.advanceTimersByTimeAsync(5_000);
    w.include();
    expect(await until(again)).toBe(w.ran[0].tx);
    expect(w.received).toHaveLength(1);
  });

  it("it went through before the tap: nobody knows which one is meant, so that is said, and the next tap is a new one", async () => {
    await closeWhileWaiting();
    w.include();
    w.quick = true;
    expect(await said(pay())).toBe("earlier");
    expect(w.ran).toHaveLength(1);
    await pay();
    expect(w.ran).toHaveLength(2);
  });

  it("another payment waits for it, then goes out by itself", async () => {
    await closeWhileWaiting();
    const other = start(SARA);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.received).toHaveLength(1);
    w.quick = true;
    w.include();
    await until(other);
    expect(w.ran.map((o) => o.nonce)).toEqual([4n, 5n]);
  });

  it("it never ran: after its end time the same payment is sent anew", async () => {
    await closeWhileWaiting();
    w.later(OP_LIFETIME_S + 1n);
    w.quick = true;
    await pay();
    expect(w.ran).toHaveLength(1);
    expect(w.received).toHaveLength(2);
  });

  it("the page says how it stands, and then how it ended", async () => {
    await closeWhileWaiting();
    const look = () => page.send.lookAt(ME, page.ops.pendingOps(ME)[0]);
    expect(await look()).toBe("waiting");
    w.include();
    expect(await look()).toBe("done");
    expect(page.ops.pendingOps(ME)).toEqual([]);
  });

  it("once its end is known, the same amount to the same person can be paid again", async () => {
    await closeWhileWaiting();
    w.include();
    await page.send.lookAt(ME, page.ops.pendingOps(ME)[0]);
    w.quick = true;
    await pay();
    await pay();
    expect(w.ran).toHaveLength(3);
  });
});

describe("nobody can say how it ended", () => {
  const unsure = async () => {
    w.forgetful = true;
    const first = said(start());
    await pass(3 * MINUTE);
    expect(await until(first)).toBe("unconfirmed");
  };

  it("the same payment is not sent again, here or after a reload", async () => {
    await unsure();
    await open();
    const again = said(start());
    await pass(3 * MINUTE);
    expect(await until(again)).toBe("unconfirmed");
    expect(w.ran).toHaveLength(1);
  });

  it("another payment is not held up by it", async () => {
    await unsure();
    await until(said(start(SARA)));
    expect(w.ran).toHaveLength(2);
  });

  it("the chain can say it later: then it is settled", async () => {
    await unsure();
    w.forgetful = false;
    expect(await said(pay())).toBe("earlier");
    expect(w.ran).toHaveLength(1);
  });

  it("it does not hold the payment for ever: after a day it is forgotten", async () => {
    await unsure();
    vi.setSystemTime(Date.now() + 25 * 60 * MINUTE);
    w.later(25n * 3600n);
    const again = said(start());
    await pass(4 * MINUTE);
    await until(again);
    expect(w.ran).toHaveLength(2);
  });
});

describe("a self-paid one without an end time", () => {
  /** It waits in the bundler, which will not include it at its price; the sarraf has filled the tank since. */
  const stuck = async () => {
    Object.assign(w, { coin: 1n, tank: false, quick: false });
    const first = said(start());
    await pass(12 * MINUTE);
    expect(await until(first)).toBe("unconfirmed");
    w.tank = true;
  };

  it("the same payment again takes its place: one of them runs, never both", async () => {
    await stuck();
    await open();
    w.quick = true;
    await pay();
    expect(w.ran).toHaveLength(1);
    const [old, next] = [w.received[1], w.received.at(-1)!];
    expect(next.nonce).toBe(old.nonce);
    expect(next.fee * 100n >= old.fee * 110n && next.tip * 100n >= old.tip * 110n).toBe(true);
    expect(page.ops.pendingOps(ME)).toEqual([]);
  });

  it("it ran after all: the same payment again is that one", async () => {
    await stuck();
    w.include();
    expect(await said(pay())).toBe("earlier");
    expect(w.ran).toHaveLength(1);
  });

  it("it runs while the next one is being signed: that one is not sent", async () => {
    await stuck();
    (account as unknown as { getNonce: () => Promise<bigint> }).getNonce = async () => (w.include(), w.nonce);
    expect(await said(pay())).toBe("unconfirmed");
    expect(w.ran).toHaveLength(1);
    expect(await said(pay())).toBe("earlier");
    expect(w.ran).toHaveLength(1);
  });

  it("another payment takes its place too: the account is not locked", async () => {
    await stuck();
    w.quick = true;
    await pay(SARA);
    expect(w.ran.map((o) => o.callData)).toEqual([w.received.at(-1)!.callData]);
  });
});

describe("another device's operation waits with the same nonce", () => {
  it("never says 'try again'; if it stays, a later payment takes its place", async () => {
    w.waiting.push({ hash: `0x${"9".repeat(64)}`, nonce: 4n, fee: 1_000_002n, tip: 1_000_000n, callData: "0x", end: null });
    expect(await until(said(start()))).toBe("unconfirmed");
    expect(await until(said(start()))).toBe("unconfirmed");
    expect(w.ran).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await pay();
    expect(w.ran).toHaveLength(1);
  });
});

describe("where it is kept", () => {
  it("before it is sent, without the signature, the amount or the recipient", async () => {
    let atSending = "";
    w.guard = () => ((atSending = [...kept.m.values()].join()), null);
    await pay();
    const [op] = JSON.parse(atSending);
    expect(Object.keys(op).sort()).toEqual(["at", "block", "fee", "hash", "nonce", "time", "tip", "validUntil", "what"]);
    expect(atSending).not.toContain(ALI[0].to.slice(2));
  });

  it.each([
    ["full", { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => {} }],
    ["closed", { getItem: () => { throw new Error("SecurityError"); }, setItem: () => { throw new Error("SecurityError"); }, removeItem: () => { throw new Error("SecurityError"); } }],
    ["damaged", { getItem: () => '[{"hash":1},null,{]', setItem: () => {}, removeItem: () => {} }],
  ])("a store that is %s does not stop a payment, and this page still does not pay twice", async (_, store) => {
    vi.stubGlobal("localStorage", store);
    await pay();
    expect(w.ran).toHaveLength(1);
  });

  it("a full store: the page itself still knows", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => {} });
    w.forgetful = true;
    const first = said(start());
    await pass(3 * MINUTE);
    expect(await until(first)).toBe("unconfirmed");
    w.forgetful = false;
    expect(await said(pay())).toBe("earlier");
    expect(w.ran).toHaveLength(1);
  });
});

describe("all tabs take turns", () => {
  it("under one lock per account; without a turn it goes on alone", async () => {
    const request = vi.fn(async (_name: string, _o: object, f: () => unknown) => f());
    vi.stubGlobal("navigator", { locks: { request } });
    await pay();
    expect(request.mock.calls[0][0]).toBe(`dovizir.send.31337.${ME}`);
    vi.stubGlobal("navigator", { locks: { request: (_: string, o: { signal: AbortSignal }) => new Promise((_r, no) => o.signal.addEventListener("abort", () => no(new Error("AbortError")))) } });
    const waiting = start(SARA);
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    await until(waiting);
    expect(w.ran).toHaveLength(2);
  });
  it("what went wrong inside the turn is not tried a second time", async () => {
    vi.stubGlobal("navigator", { locks: { request: async (_: string, _o: object, f: () => unknown) => f() } });
    w.guard = () => ({ code: -32602, message: "no" });
    await until(said(start()));
    expect(w.received).toHaveLength(1);
  });
});

describe("a top-up", () => {
  beforeEach(async () => {
    vi.doMock("./passkey", () => ({ peekCredential: () => ({}), getSmartAccount: async () => account }));
    vi.doMock("@/lib/tank/price", () => ({ topUpMinimum: async () => 10n ** 30n }));
    await open();
  });
  afterEach(() => { vi.doUnmock("./passkey"); vi.doUnmock("@/lib/tank/price"); });
  const fuel = () => until(said(page.send.sendFuel(5_000_000n)));

  it("is judged by its own transaction", async () => {
    expect(await fuel()).toBe("went through");
    w.fuelled = false;
    expect(await fuel()).toBe("top-up-failed");
  });

  it("that cannot be read afterwards may have worked: not a failure, and not sent again", async () => {
    w.guard = () => ((w.deaf = true), null);
    const first = said(page.send.sendFuel(5_000_000n));
    await pass(MINUTE);
    expect(await until(first)).toBe("unconfirmed");
  });

  it("whose page was closed is the same one when it is tried again", async () => {
    w.quick = false;
    void page.send.sendFuel(5_000_000n).catch(() => {});
    await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
    await open();
    w.include();
    expect(await fuel()).toBe("earlier");
    expect(w.received).toHaveLength(1);
  });

  it("whose page was closed and whose exchange failed: that is said", async () => {
    w.quick = false;
    void page.send.sendFuel(5_000_000n).catch(() => {});
    await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
    await open();
    w.fuelled = false;
    w.include();
    expect(await fuel()).toBe("top-up-failed");
  });
});
