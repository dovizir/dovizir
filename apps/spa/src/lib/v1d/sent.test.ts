// A sent transaction is followed until the chain says how it ended, and is
// remembered for as long as that takes.
import { describe, expect, it, vi } from "vitest";
import { FORGOTTEN_MS, followSent, forgetSent, rememberedSent, rememberSent, sentKey, type Sent } from "./sent";

const HASH = `0x${"a".repeat(64)}` as const;
const NEXT = `0x${"b".repeat(64)}` as const;
const ME = `0x${"1".repeat(40)}` as const;
const NOW = 1_800_000_000_000;
const sent: Sent = { hash: HASH, at: NOW };
const error = (name: string) => Object.assign(new Error(name), { name });

type Wait = () => { status?: "success" | "reverted"; hash?: string; replaced?: string } | Error;

/** A chain whose waits end one after the other as given; the last one repeats. */
function chain(waits: Wait[], o: { tx?: { from: typeof ME; nonce: number } | null; count?: number; receipt?: boolean } = {}) {
  let i = 0;
  const c = {
    waitForTransactionReceipt: vi.fn(async (a: { hash: string; onReplaced?: (r: { reason: string }) => void }) => {
      const r = waits[Math.min(i++, waits.length - 1)]();
      if (r instanceof Error) throw r;
      if (r.replaced) a.onReplaced?.({ reason: r.replaced });
      return { status: r.status ?? "success", transactionHash: r.hash ?? HASH };
    }),
    getTransaction: vi.fn(async () => {
      if (!o.tx) throw error("TransactionNotFoundError");
      return o.tx;
    }),
    getTransactionCount: vi.fn(async () => o.count ?? 0),
    getTransactionReceipt: vi.fn(async () => {
      if (!o.receipt) throw error("TransactionReceiptNotFoundError");
      return {};
    }),
  };
  return c as typeof c & Parameters<typeof followSent>[0];
}
const quick = { pause: async () => {}, now: () => NOW };
const timeout = () => error("WaitForTransactionReceiptTimeoutError");

describe("following a sent transaction", () => {
  it("ends with what its receipt says", async () => {
    expect(await followSent(chain([() => ({})]), sent, {}, quick)).toEqual({ end: "done", hash: HASH });
    expect(await followSent(chain([() => ({ status: "reverted" })]), sent, {}, quick)).toEqual({ end: "refused", hash: HASH });
  });

  it("goes on through timeouts and failed reads, and says that it is late", async () => {
    const late = vi.fn();
    const c = chain([timeout, () => new Error("fetch failed"), timeout, () => ({})], { tx: { from: ME, nonce: 4 }, count: 4 });
    expect(await followSent(c, sent, { late }, quick)).toEqual({ end: "done", hash: HASH });
    expect(late).toHaveBeenCalledTimes(3);
    expect(new Set(c.waitForTransactionReceipt.mock.calls.map(([a]) => a.hash))).toEqual(new Set([HASH]));
  });

  it("tells a higher fee from a cancellation, and both from something else", async () => {
    const replaced = (reason: string) => followSent(chain([() => ({ replaced: reason, hash: NEXT })]), sent, {}, quick);
    expect(await replaced("repriced")).toEqual({ end: "done", hash: NEXT });
    expect(await replaced("cancelled")).toEqual({ end: "cancelled" });
    expect(await replaced("replaced")).toEqual({ end: "unknown" });
  });

  it("learns the sender and number, and with them notices that another took its place", async () => {
    const learned = vi.fn();
    const c = chain([timeout], { tx: { from: ME, nonce: 4 }, count: 5 });
    expect(await followSent(c, sent, { learned }, quick)).toEqual({ end: "unknown" });
    expect(learned).toHaveBeenCalledWith({ ...sent, from: ME, nonce: 4 });
    expect(c.getTransactionCount).toHaveBeenCalledWith({ address: ME });
  });

  it("a receipt that only some nodes have yet is waited for", async () => {
    const c = chain([timeout, timeout, timeout, () => ({})], { count: 5, receipt: true });
    expect(await followSent(c, { ...sent, from: ME, nonce: 4 }, {}, quick)).toEqual({ end: "done", hash: HASH });
  });

  it("one that no node knows is given a day", async () => {
    let waits = 0;
    const c = chain([() => (++waits > 5 ? {} : timeout())]);
    expect(await followSent(c, sent, {}, quick)).toEqual({ end: "done", hash: HASH });
    expect(await followSent(chain([timeout]), { ...sent, at: NOW - FORGOTTEN_MS - 1 }, {}, quick)).toEqual({ end: "unknown" });
  });
});

describe("remembering it", () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  it("by chain, account and action", () => {
    const s = store();
    const k = sentKey(42220, "0xAB", "0xC.pay.");
    rememberSent(k, sent, s);
    expect(rememberedSent(sentKey(42220, "0xab", "0xc.PAY."), s)).toEqual(sent);
    for (const other of [sentKey(1, "0xab", "0xc.pay."), sentKey(42220, "0xac", "0xc.pay."), sentKey(42220, "0xab", "0xc.pay.1")]) expect(rememberedSent(other, s)).toBeNull();
  });
  it("until that one ended: a later one stays", () => {
    const s = store();
    rememberSent("k", { ...sent, hash: NEXT }, s);
    forgetSent("k", HASH, s);
    expect(rememberedSent("k", s)?.hash).toBe(NEXT);
    forgetSent("k", NEXT, s);
    expect(rememberedSent("k", s)).toBeNull();
  });
  it("without storage it is known until the page is closed; ignores what it cannot read", () => {
    const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => {} };
    rememberSent("k", sent, broken);
    expect(rememberedSent("k", broken)).toEqual(sent);
    forgetSent("k", HASH, broken);
    expect(rememberedSent("k", broken)).toBeNull();
    for (const junk of ["{", "1", '{"hash":"0x1","at":1}', `{"hash":"${HASH}"}`]) expect(rememberedSent("k", { ...broken, getItem: () => junk })).toBeNull();
  });
});
