/**
 * Independent verification of PR #93 (courier on RC1), app side.
 *
 * A1: the settlement loop sent a sponsored relay whenever preflight said "ok".
 *     preflight checks neither the signature nor the protocol pause, so a
 *     forged keyOnly note or a paused guard produced INCLUDED ops that revert
 *     at the paymaster's cost, and "error" notes were retried every 20 s until
 *     the payee's daily quota was gone. Fix: dry-run relay() (eth_call) first.
 * A3: a reservation was freed at validBefore by the PAYER's clock; the relay
 *     honours it by the chain's clock. Fix: a grace period.
 */
import { describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { classifyInbox, classifyOutbox, simulateRelay, statusFromError } from "./relay";
import { RESERVE_GRACE_S, reservedByTranche } from "./reserve";
import type { CourierNote } from "./codec";
import type { OutboxItem } from "./store";

const PAYEE = "0x00000000000000000000000000000000000000b0" as Hex;
const NOW = 1_800_000_000;
const note = {
  chainId: 42220,
  relay: "0x00000000000000000000000000000000000000ee",
  auth: {
    from: "0x00000000000000000000000000000000000000a1",
    to: PAYEE,
    id: 7n,
    amount: 100n,
    validAfter: BigInt(NOW - 300),
    validBefore: BigInt(NOW + 3600),
    nonce: `0x${"11".repeat(32)}`,
  },
} as unknown as CourierNote;

const reverting = (reason: string) => ({
  simulateContract: vi.fn(async () => {
    const e = new Error(`The contract function "relay" reverted with the following reason:\n${reason}`);
    (e as { shortMessage?: string }).shortMessage = e.message;
    throw e;
  }),
});

describe("verify #93 A1: no sponsored relay that is bound to revert", () => {
  it("preflight cannot see a pause or a forged signature: it says ready", () => {
    // Both of these relays revert on-chain, yet the chain read classifies them
    // as ready to send. Hence the dry run below.
    expect(
      classifyInbox({ state: "unused", preflight: "ok", now: NOW, validAfter: note.auth.validAfter, validBefore: note.auth.validBefore }),
    ).toBe("ready");
  });

  it("a paused guard is caught for free and stays retryable (error), not sent", async () => {
    const c = reverting("Guard: paused");
    expect(await simulateRelay(c, note, "0x", PAYEE)).toBe("error");
    expect(c.simulateContract).toHaveBeenCalledOnce();
    expect(c.simulateContract.mock.calls[0]).toBeDefined();
  });

  it("a forged or revoked-key signature is terminal (invalid) after one free eth_call", async () => {
    expect(await simulateRelay(reverting("Courier: invalid signature"), note, "0x", PAYEE)).toBe("invalid");
  });

  it("the double-spend loser and a cap are reported as such", async () => {
    expect(await simulateRelay(reverting("IouToken: insufficient balance"), note, "0x", PAYEE)).toBe("doubleSpend");
    expect(await simulateRelay(reverting("Guard: wallet cap"), note, "0x", PAYEE)).toBe("cap");
  });

  it("a relay that would settle is sent (null), simulated as the payee", async () => {
    const c = { simulateContract: vi.fn(async () => ({ result: undefined, request: {} })) };
    expect(await simulateRelay(c, note, "0xabcd", PAYEE)).toBeNull();
    const arg = (c.simulateContract.mock.calls[0] as unknown[])[0] as { functionName: string; account: Hex; address: Hex };
    expect(arg.functionName).toBe("relay");
    expect(arg.account).toBe(PAYEE);
    expect(arg.address).toBe(note.relay);
  });

  it("an RPC failure is transient", async () => {
    expect(statusFromError(new Error("fetch failed"))).toBe("error");
  });
});

describe("verify #93 A3: reservations survive a payer clock that runs ahead", () => {
  const item: OutboxItem = {
    key: "k",
    note: "",
    from: note.auth.from,
    to: PAYEE,
    id: "7",
    amount: "100",
    validBefore: NOW,
    status: "pending",
    createdAt: 0,
    updatedAt: 0,
  };

  it("still reserved just after the local expiry, freed after the grace", () => {
    expect(reservedByTranche([item], note.auth.from, (NOW + 60) * 1000).get("7")).toBe(100n);
    expect(reservedByTranche([item], note.auth.from, (NOW + RESERVE_GRACE_S) * 1000).size).toBe(0);
  });

  it("the outbox is not marked expired inside the grace either", () => {
    expect(classifyOutbox({ state: "unused", now: NOW + 60, validBefore: BigInt(NOW) })).toBe("pending");
    expect(classifyOutbox({ state: "unused", now: NOW + RESERVE_GRACE_S, validBefore: BigInt(NOW) })).toBe("expired");
  });
});
