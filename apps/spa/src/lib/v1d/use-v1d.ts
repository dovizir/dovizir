"use client";

import { useState } from "react";
import { useAccount, usePublicClient, useWriteContract, useSignTypedData } from "wagmi";
import { isAddress, type Abi, type Hex } from "viem";
import { buildDeskAccessTypedData, getChainId, getProtocolGuard } from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { INDEXER_URL } from "@/lib/indexer";
import { scrub } from "@/lib/directory";
import type { JoinRow } from "@/lib/v1h/verify-join";

export const fmt6 = (v: bigint) =>
  (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Parse a pasted address, or a JSON/QR payload containing an `account`/`address` field. */
export function parseAccount(raw: string): Hex | null {
  const s = raw.trim();
  if (isAddress(s)) return s as Hex;
  try {
    const j = JSON.parse(s);
    const a = j.account ?? j.address;
    if (typeof a === "string" && isAddress(a)) return a as Hex;
  } catch {
    /* not json */
  }
  const m = s.match(/0x[0-9a-fA-F]{40}/);
  return m ? (m[0] as Hex) : null;
}

export type TxState = { status: "idle" | "pending" | "done" | "error"; hash?: Hex; error?: string };

/** One write at a time with visible state: wallet prompt -> mined -> done/error. */
export function useTx() {
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const [state, setState] = useState<TxState>({ status: "idle" });

  async function send(req: { address: Hex; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint; chainId?: number }) {
    setState({ status: "pending" });
    try {
      const hash = await writeContractAsync(req as never);
      setState({ status: "pending", hash });
      const receipt = await publicClient!.waitForTransactionReceipt({ hash });
      if (receipt.status === "reverted") throw new Error("The contract refused the transaction.");
      setState({ status: "done", hash });
      return hash;
    } catch (e) {
      // viem calls anything our connector throws "unknown": its own words are in `details`.
      const err = e as { shortMessage?: string; details?: string; message: string };
      const msg = (err.shortMessage?.startsWith("An unknown RPC error") && err.details) || err.shortMessage || err.message;
      setState({ status: "error", error: scrub(msg).slice(0, 240) });
      return undefined;
    }
  }
  return { state, send, reset: () => setState({ status: "idle" }) };
}

/** Desk access signature, cached ~9 minutes in memory (server TTL is 10). */
let cached: { sarraf: string; at: number; issuedAt: string; signature: Hex } | null = null;

export function useDeskQueue() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();

  async function call(dismiss?: string): Promise<(JoinRow & { createdAt: number })[]> {
    if (!address) throw new Error("not connected");
    const nowS = Math.floor(Date.now() / 1000);
    // A dismiss consumes its signature server-side: always sign afresh for one.
    if (dismiss || !cached || cached.sarraf !== address || nowS - Number(cached.issuedAt) > 540) {
      const typed = buildDeskAccessTypedData({ sarraf: address, purpose: "members-queue", issuedAt: BigInt(nowS) }, getChainId(), getProtocolGuard());
      const signature = await signTypedDataAsync(typed as never);
      cached = { sarraf: address, at: nowS, issuedAt: String(nowS), signature };
    }
    const res = await fetch(`${INDEXER_URL}/members/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access: { sarraf: address, purpose: "members-queue", issuedAt: cached.issuedAt },
        signature: cached.signature,
        ...(dismiss ? { dismiss } : {}),
      }),
    });
    if (!res.ok) {
      cached = null;
      throw new Error(`queue ${res.status}`);
    }
    return (await res.json()).requests;
  }
  return { call };
}

export function useV1() {
  const { addresses, v1 } = useAddresses();
  return { ...addresses, ...v1 };
}
