/**
 * Settlement: classify a note against the chain, and relay it.
 *
 * The chain read is two views on the relay — stateOf(from, nonce) and the
 * time-free preflight(auth) the paymaster itself runs — so the app shows the
 * same reason the paymaster would refuse with, before spending anything.
 */
import { parseAbi, type Hex, type PublicClient } from "viem";
import { COURIER_PREFLIGHT, COURIER_STATE, type CourierPreflight, type CourierState } from "@dovizir/sdk";
import type { CourierNote } from "./codec";
import type { InboxStatus, OutboxStatus } from "./store";

/** The relay surface the app calls (human-readable: viem infers the struct). */
export const relayAbi = parseAbi([
  "struct Authorization { address from; address to; uint256 id; uint256 amount; uint256 validAfter; uint256 validBefore; bytes32 nonce; }",
  "function relay(Authorization a, bytes signature)",
  "function cancelAuthorization(bytes32 nonce)",
  "function preflight(Authorization a) view returns (uint8)",
  "function stateOf(address from, bytes32 nonce) view returns (uint8)",
]);

export type Classified = InboxStatus | "ready";

export function classifyInbox(p: {
  state: CourierState;
  preflight: CourierPreflight;
  now: number;
  validAfter: bigint;
  validBefore: bigint;
}): Classified {
  if (p.state === "relayed") return "settled";
  if (p.state === "canceled") return "canceled";
  if (BigInt(p.now) >= p.validBefore) return "expired";
  switch (p.preflight) {
    case "ok":
      return BigInt(p.now) > p.validAfter ? "ready" : "pending";
    case "insufficientBalance":
      return "doubleSpend";
    case "walletCap":
      return "cap";
    case "notOptedIn":
      return "notOptedIn";
    case "nonceUsed":
      // Raced: the state flipped between our two reads. Never guess
      // "settled" (it may be a cancel): re-read on the next round.
      return "error";
    default:
      return "invalid"; // badParties / zeroAmount / badWindow: can never settle
  }
}

export function classifyOutbox(p: { state: CourierState; now: number; validBefore: bigint }): OutboxStatus {
  if (p.state === "relayed") return "settled";
  if (p.state === "canceled") return "canceled";
  if (BigInt(p.now) >= p.validBefore) return "expired";
  return "pending";
}

export async function readNoteOnchain(client: PublicClient, note: CourierNote) {
  const [state, preflight] = await Promise.all([
    client.readContract({ address: note.relay, abi: relayAbi, functionName: "stateOf", args: [note.auth.from, note.auth.nonce] }),
    client.readContract({ address: note.relay, abi: relayAbi, functionName: "preflight", args: [note.auth as never] }),
  ]);
  return { state: COURIER_STATE[Number(state)] ?? "unused", preflight: COURIER_PREFLIGHT[Number(preflight)] ?? "badParties" } as {
    state: CourierState;
    preflight: CourierPreflight;
  };
}

/** Map a relay / paymaster revert to the status the payee should see. */
export function statusFromError(e: unknown): InboxStatus {
  const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  if (/insufficient balance/i.test(m)) return "doubleSpend";
  if (/wallet cap/i.test(m)) return "cap";
  if (/not opted in|not owner nor approved/i.test(m)) return "notOptedIn";
  // "used" may be a cancel as well as someone else's relay: re-read, never assume paid.
  if (/authorization used|nonce used/i.test(m)) return "error";
  if (/expired/i.test(m)) return "expired";
  if (/invalid signature|bad note|bad parties|zero amount|window/i.test(m)) return "invalid";
  return "error";
}
