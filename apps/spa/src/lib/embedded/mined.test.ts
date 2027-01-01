import { describe, expect, it } from "vitest";
import { mined, WAIT_MS } from "./mined";
import { sponsorMessage } from "./sponsor-message";

const HASH = `0x${"a".repeat(64)}` as const;

describe("waiting for an operation", () => {
  it("goes on through timeouts and failed reads, for the same operation", async () => {
    const asked: string[] = [];
    const receipt = { success: true } as never;
    const bundler = { waitForUserOperationReceipt: async ({ hash }: { hash: string }) => { asked.push(hash); if (asked.length < 4) throw new Error("timeout"); return receipt; } };
    expect(await mined(bundler, HASH, { pause: async () => {} })).toBe(receipt);
    expect(asked).toEqual([HASH, HASH, HASH, HASH]);
  });
  it("after ten minutes says that nobody knows", async () => {
    let t = 0;
    const bundler = { waitForUserOperationReceipt: async () => { t += 120_000; throw new Error("timeout"); } };
    await expect(mined(bundler, HASH, { pause: async () => {}, now: () => t })).rejects.toThrow(sponsorMessage("unconfirmed"));
    expect(t).toBe(WAIT_MS);
  });
});
