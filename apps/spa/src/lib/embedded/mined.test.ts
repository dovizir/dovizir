import { describe, expect, it } from "vitest";
import { fateAt, mined, RECEIPT_MS, unanswered, WAIT_MS, type Fate } from "./mined";
import { sponsorMessage } from "./sponsor-message";

const HASH = `0x${"a".repeat(64)}` as const;
const receipt = { success: true } as never;

describe("waiting for an operation", () => {
  it("goes on through timeouts and failed reads, for the same operation", async () => {
    const asked: string[] = [];
    const bundler = { waitForUserOperationReceipt: async ({ hash }: { hash: string }) => { asked.push(hash); if (asked.length < 4) throw new Error("timeout"); return receipt; } };
    const fate = async (): Promise<Fate> => { throw new Error("rpc down"); };
    expect(await mined(bundler, HASH, { pause: async () => {}, fate })).toBe(receipt);
    expect(asked).toEqual([HASH, HASH, HASH, HASH]);
  });
  it("after ten minutes says that nobody knows", async () => {
    let t = 0;
    const bundler = { waitForUserOperationReceipt: async () => { t += 120_000; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, now: () => t })).rejects.toThrow(sponsorMessage("unconfirmed"));
    expect(t).toBe(WAIT_MS);
  });
  it("invites another try only once the chain shows that it can never run", async () => {
    const fates: Fate[] = ["open", "open", "over"];
    let asked = 0;
    const bundler = { waitForUserOperationReceipt: async () => { asked++; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, fate: async () => fates.shift()! })).rejects.toThrow(sponsorMessage("ended"));
    expect(asked).toBe(3);
  });
  it("a used nonce without a receipt: nobody knows, and it does not take ten minutes", async () => {
    let t = 0;
    const bundler = { waitForUserOperationReceipt: async () => { t += 15_000; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, now: () => t, fate: async () => "used" })).rejects.toThrow(sponsorMessage("unconfirmed"));
    expect(t).toBeLessThanOrEqual(RECEIPT_MS + 15_000);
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
  it("with a refusal was not", () => {
    expect(unanswered(error("HttpRequestError", { status: 429 }))).toBe(false);
    expect(unanswered(new Error("AA33 reverted: Paymaster: tank empty"))).toBe(false);
  });
});
