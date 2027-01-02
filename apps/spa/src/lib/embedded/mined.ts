/**
 * How an operation ended, by the chain itself.
 * Waits for one the bundler has taken. A slow network or a failed read
 * says nothing about it, so the wait goes on until the chain itself shows how it
 * ended: a receipt, or a block after its end time in which its nonce is unused.
 * Only then can it never run, and only then is the person told to try again. If
 * the chain cannot say within WAIT_MS, they are told that nobody knows.
 */
import { parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { UserOperationReceipt } from "viem/account-abstraction";
import { OP_NONCE_KEY } from "@dovizir/sdk";
import { MAX_TAIL_BLOCKS } from "@/lib/v1c/recovery-opt";
import { sponsorMessage } from "./sponsor-message";

export const WAIT_MS = 10 * 60_000;
/** Nobody can say how it ended although the chain was asked: its receipt may still come this much later. */
export const RECEIPT_MS = 60_000;

/** "open": it can still run. "used": its nonce is used. "over": it can never run. */
export type Fate = "open" | "used" | "over";

/** What one block says about an operation. Both facts must be of the SAME block. */
export function fateAt(op: { nonce: bigint; validUntil?: bigint }, block: { nonce: bigint; timestamp: bigint }): Fate {
  if (block.nonce > op.nonce) return "used";
  return op.validUntil !== undefined && block.timestamp > op.validUntil ? "over" : "open";
}

/** It can never run: trying again is safe. */
export class NeverRan extends Error {
  constructor() {
    super(sponsorMessage("ended"));
  }
}

const entryPointAbi = parseAbi([
  "function getNonce(address, uint192) view returns (uint256)",
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);

export type End =
  | { end: "open" | "never" | "unknown" }
  | { end: "ran"; success: boolean; tx: Hex; block: bigint };

/** Blocks to look through at most, in steps the RPC allows. */
const LOOK_STEPS = 50n;

type Asked = { hash: Hex; nonce: bigint; validUntil?: bigint; block: bigint };

/**
 * How it ended, from the chain alone, now. A used nonce names the operation
 * that used it in the EntryPoint's event: only finding THAT one settles
 * whether it was ours. Finding nothing settles nothing (a node that is behind).
 * Throws when the chain could not be asked at all.
 */
export async function endOf(pub: Pick<PublicClient, "getBlock" | "readContract" | "getLogs">, entryPoint: Address, sender: Address, op: Asked): Promise<End> {
  const { number, timestamp } = await pub.getBlock();
  const nonce = await pub.readContract({ address: entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [sender, OP_NONCE_KEY], blockNumber: number });
  const fate = fateAt(op, { nonce, timestamp });
  if (fate !== "used") return { end: fate === "over" ? "never" : "open" };
  try {
    let from = op.block;
    for (let i = 0n; i < LOOK_STEPS && from <= number; i++, from += MAX_TAIL_BLOCKS) {
      const to = from + MAX_TAIL_BLOCKS - 1n;
      const logs = await pub.getLogs({ address: entryPoint, event: entryPointAbi[1], args: { sender }, fromBlock: from, toBlock: to < number ? to : number });
      const it = logs.find((l) => l.args.nonce === op.nonce);
      if (!it) {
        // Past its end time there is nothing to find. If its number was still free then, another one used it later.
        if (to >= number || op.validUntil === undefined) continue;
        if ((await pub.getBlock({ blockNumber: to })).timestamp <= op.validUntil) continue;
        const then = await pub.readContract({ address: entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [sender, OP_NONCE_KEY], blockNumber: to }).catch(() => null);
        if (then === null) continue; // a node that keeps no old state: look for the event of the one that used it
        return { end: then <= op.nonce ? "never" : "unknown" };
      }
      if (it.args.userOpHash?.toLowerCase() !== op.hash.toLowerCase()) return { end: "never" };
      return { end: "ran", success: !!it.args.success, tx: it.transactionHash!, block: it.blockNumber! };
    }
  } catch {
    /* these logs cannot be read here */
  }
  return { end: "unknown" };
}

/** The bundler holds ANOTHER operation with the same nonce, and so did not take this one. */
export function conflicts(e: unknown): boolean {
  for (let x = e as { message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x)
    if (/already (present )?in (the )?mempool|same sender and nonce|another deployment operation/i.test(x.message ?? "")) return true;
  return false;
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

/** What the callers need of a receipt. */
export type Mined = { success: boolean; receipt: { blockNumber: bigint; transactionHash: Hex } };

export async function mined(
  bundler: { waitForUserOperationReceipt(a: { hash: Hex; timeout?: number }): Promise<UserOperationReceipt> },
  hash: Hex,
  o: { end?: () => Promise<End>; waitMs?: number; pause?: (ms: number) => Promise<unknown>; now?: () => number } = {},
): Promise<Mined> {
  const pause = o.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  let until = now() + (o.waitMs ?? WAIT_MS);
  let used = false;
  let last = false;
  for (;;) {
    // Before the receipt is asked for: one that came in between is then seen.
    const e: End = (await o.end?.().catch(() => undefined)) ?? { end: "open" };
    if (e.end === "ran") return { success: e.success, receipt: { blockNumber: e.block, transactionHash: e.tx } };
    try {
      return await bundler.waitForUserOperationReceipt({ hash, timeout: e.end === "never" ? 1_000 : 15_000 });
    } catch {
      if (e.end === "never") throw new NeverRan();
      if (e.end === "unknown" && !used) {
        used = true;
        until = Math.min(until, now() + RECEIPT_MS);
      }
      // A phone that slept past the end asks once more: what it knows is from before.
      if (last) throw new Error(sponsorMessage("unconfirmed"));
      last = now() >= until;
      await pause(2_000);
    }
  }
}
