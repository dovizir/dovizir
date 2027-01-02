/**
 * Waits for an operation the bundler has taken. A slow network or a failed read
 * says nothing about it, so the wait goes on; only after WAIT_MS without a
 * receipt is the person told that nobody knows, and to look before trying again.
 */
import type { Hex } from "viem";
import type { UserOperationReceipt } from "viem/account-abstraction";
import { sponsorMessage } from "./sponsor-message";

export const WAIT_MS = 10 * 60_000;

export async function mined(
  bundler: { waitForUserOperationReceipt(a: { hash: Hex }): Promise<UserOperationReceipt> },
  hash: Hex,
  o: { pause?: (ms: number) => Promise<unknown>; now?: () => number } = {},
): Promise<UserOperationReceipt> {
  const pause = o.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const until = now() + WAIT_MS;
  for (;;) {
    try {
      return await bundler.waitForUserOperationReceipt({ hash });
    } catch {
      if (now() >= until) throw new Error(sponsorMessage("unconfirmed"));
      await pause(2_000);
    }
  }
}
