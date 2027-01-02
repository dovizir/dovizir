import { describe, expect, it } from "vitest";
import { fateAt, mined, RECEIPT_MS, unanswered, WAIT_MS, conflicts, endOf, type End } from "./mined";
import { sponsorMessage } from "./sponsor-message";

const HASH = `0x${"a".repeat(64)}` as const;
const receipt = { success: true } as never;

describe("waiting for an operation", () => {
  it("goes on through timeouts and failed reads, for the same operation", async () => {
    const asked: string[] = [];
    const bundler = { waitForUserOperationReceipt: async ({ hash }: { hash: string }) => { asked.push(hash); if (asked.length < 4) throw new Error("timeout"); return receipt; } };
    const end = async (): Promise<End> => { throw new Error("rpc down"); };
    expect(await mined(bundler, HASH, { pause: async () => {}, end })).toBe(receipt);
    expect(asked).toEqual([HASH, HASH, HASH, HASH]);
  });
  it("after ten minutes, and one more look, says that nobody knows", async () => {
    let t = 0;
    const bundler = { waitForUserOperationReceipt: async () => { t += 120_000; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, now: () => t })).rejects.toThrow(sponsorMessage("unconfirmed"));
    expect(t).toBe(WAIT_MS + 120_000);
  });
  it("invites another try only once the chain shows that it can never run", async () => {
    const ends = (["open", "open", "never"] as const).map((end) => ({ end }));
    let asked = 0;
    const bundler = { waitForUserOperationReceipt: async () => { asked++; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, end: async () => ends.shift()! })).rejects.toThrow(sponsorMessage("ended"));
    expect(asked).toBe(3);
  });
  it("a used nonce without a receipt: nobody knows, and it does not take ten minutes", async () => {
    let t = 0;
    const bundler = { waitForUserOperationReceipt: async () => { t += 15_000; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, now: () => t, end: async () => ({ end: "unknown" }) })).rejects.toThrow(sponsorMessage("unconfirmed"));
    expect(t).toBeLessThanOrEqual(RECEIPT_MS + 30_000);
  });
});

describe("a phone that slept through the end", () => {
  const asleep = (ends: End[]) => {
    let t = 0;
    const bundler = { waitForUserOperationReceipt: async () => { t += 11 * 60_000; throw new Error("timeout"); } };
    return mined(bundler, HASH, { pause: async () => {}, now: () => t, end: async () => ends.shift()! });
  };
  it("asks the chain once more before it says that nobody knows", async () => {
    await expect(asleep([{ end: "open" }, { end: "never" }])).rejects.toThrow(sponsorMessage("ended"));
    expect(await asleep([{ end: "open" }, { end: "ran", success: true, tx: HASH, block: 9n }])).toEqual({ success: true, receipt: { blockNumber: 9n, transactionHash: HASH } });
  });
});

describe("the chain's own word about an operation whose nonce is used", () => {
  const OTHER = `0x${"b".repeat(64)}` as const;
  const ME = "0x00000000000000000000000000000000000000aa";
  const steps: bigint[][] = [];
  const pub = (logs: (from: bigint, to: bigint) => object[]) => ({
    getBlock: async () => ({ number: 5_000n, timestamp: 1n }),
    readContract: async () => 8n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (steps.push([fromBlock, toBlock]), logs(fromBlock, toBlock)),
  }) as never;
  const op = { hash: HASH, nonce: 7n, block: 100n };
  const event = (userOpHash: string, nonce: bigint, success = true) => ({ args: { userOpHash, nonce, success }, transactionHash: OTHER, blockNumber: 4_000n });

  it("its own event: it ran, and how", async () => {
    expect(await endOf(pub((from) => (from > 3_000n ? [event(HASH, 7n, false)] : [event(OTHER, 6n)])), ME, ME, op)).toEqual({ end: "ran", success: false, tx: OTHER, block: 4_000n });
    expect(steps.every(([a, b]) => b - a < 2_000n)).toBe(true);
  });
  it("another one's event with its nonce: it never ran", async () => {
    expect(await endOf(pub(() => [event(OTHER, 7n)]), ME, ME, op)).toEqual({ end: "never" });
  });
  it("no event, or logs that cannot be read: unknown, never 'try again'", async () => {
    expect(await endOf(pub(() => []), ME, ME, op)).toEqual({ end: "unknown" });
    expect(await endOf(pub(() => { throw new Error("range"); }), ME, ME, op)).toEqual({ end: "unknown" });
  });
});

describe("what a block says about an operation", () => {
  const op = { nonce: 7n, validUntil: 1_000n };
  it("its last second is still open; after it, an unused nonce means it can never run", () => {
    expect(fateAt(op, { nonce: 7n, timestamp: 1_000n })).toBe("open");
    expect(fateAt(op, { nonce: 7n, timestamp: 1_001n })).toBe("over");
  });
  it("a used nonce is never 'over': it may be the payment itself", () => {
    expect(fateAt(op, { nonce: 8n, timestamp: 5_000n })).toBe("used");
  });
  it("without an end time it stays open", () => {
    expect(fateAt({ nonce: 7n }, { nonce: 7n, timestamp: 10n ** 12n })).toBe("open");
  });
});

describe("a send that failed", () => {
  const error = (name: string, more: object = {}) => Object.assign(new Error(name), { name }, more);
  it("without an answer, or with the answer to a repeated request, may have been taken", () => {
    expect(unanswered(error("TimeoutError"))).toBe(true);
    expect(unanswered(new Error("x", { cause: error("HttpRequestError", { status: 502 }) }))).toBe(true);
    expect(unanswered(new Error("Already known"))).toBe(true);
    expect(unanswered(new Error("AA25 invalid account nonce: User operation already present in mempool"))).toBe(true);
  });
  it("because another one with its nonce waits there is told apart", () => {
    expect(conflicts(new Error("x", { cause: new Error("AA25 invalid account nonce: User operation already present in mempool, bump the gas price by minimum 10%") }))).toBe(true);
    expect(conflicts(new Error("AA25 invalid account nonce: Another UserOperation with same sender and nonce is already being processed"))).toBe(true);
    expect(conflicts(new Error("Already known"))).toBe(false);
    expect(conflicts(new Error("AA25 invalid account nonce"))).toBe(false);
  });
  it("with a refusal was not", () => {
    expect(unanswered(error("HttpRequestError", { status: 429 }))).toBe(false);
    expect(unanswered(new Error("AA33 reverted: Paymaster: tank empty"))).toBe(false);
  });
});
