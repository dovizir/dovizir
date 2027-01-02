/**
 * Waits for an operation the bundler has taken. A slow network or a failed read
 * says nothing about it, so the wait goes on until the chain itself shows how it
 * ended: a receipt, or a block after its end time in which its nonce is unused.
 * Only then can it never run, and only then is the person told to try again. If
 * the chain cannot say within WAIT_MS, they are told that nobody knows.
 */
import type { Hex } from "viem";
import type { UserOperationReceipt } from "viem/account-abstraction";
import { sponsorMessage } from "./sponsor-message";

export const WAIT_MS = 10 * 60_000;
/** An operation whose nonce is used has run, or another one has in its place.
 *  Its receipt may come this much later. */
export const RECEIPT_MS = 60_000;

/** "open": it can still run. "used": its nonce is used. "over": it can never run. */
export type Fate = "open" | "used" | "over";

/** What one block says about an operation. Both facts must be of the SAME block. */
export function fateAt(op: { nonce: bigint; validUntil?: bigint }, block: { nonce: bigint; timestamp: bigint }): Fate {
  if (block.nonce > op.nonce) return "used";
  return op.validUntil !== undefined && block.timestamp > op.validUntil ? "over" : "open";
}

/**
 * Did this send fail without an answer that settles it? A lost connection does
 * not say whether the bundler has the operation; nor do the answers to a
 * repeated request whose first copy was taken (AA10, AA25, "Already known").
 */
export function unanswered(e: unknown): boolean {
  for (let x = e as { name?: string; status?: number; message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    if (/\bAA(10|25)\b|already known/i.test(x.message ?? "")) return true;
    if (x.name === "TimeoutError") return true;
    if (x.name === "HttpRequestError") return x.status !== 429;
  }
  return false;
}

export async function mined(
  bundler: { waitForUserOperationReceipt(a: { hash: Hex; timeout?: number }): Promise<UserOperationReceipt> },
  hash: Hex,
  o: { fate?: () => Promise<Fate>; pause?: (ms: number) => Promise<unknown>; now?: () => number } = {},
): Promise<UserOperationReceipt> {
  const pause = o.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  let until = now() + WAIT_MS;
  let used = false;
  for (;;) {
    // Before the receipt is asked for: one that came in between is then seen.
    const fate = (await o.fate?.().catch(() => undefined)) ?? "open";
    try {
      return await bundler.waitForUserOperationReceipt({ hash, timeout: fate === "over" ? 1_000 : 15_000 });
    } catch {
      if (fate === "over") throw new Error(sponsorMessage("ended"));
      if (fate === "used" && !used) {
        used = true;
        until = Math.min(until, now() + RECEIPT_MS);
      }
      if (now() >= until) throw new Error(sponsorMessage("unconfirmed"));
      await pause(2_000);
    }
  }
}
