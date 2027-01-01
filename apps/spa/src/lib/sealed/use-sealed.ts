"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { sealedPayAbi, sealKeyOf } from "@dovizir/sdk";
import { SEALED_PAY, SEALED_PAY_ADDRESS } from "./flag";
import { loadSealed, sealedStatus, settleSealed, type SealedItem, type SealedStatus } from "./pending";

/** This phone's sealed payments and what the contract says about each. */
export function useSealed() {
  const { address } = useAccount();
  const client = usePublicClient();
  const q = useQuery({
    queryKey: ["sealed", address],
    enabled: SEALED_PAY && !!address && !!client,
    // Seconds matter while one is on its way; otherwise there is nothing to ask.
    refetchInterval: (x) => {
      const rows = x.state.data ?? [];
      const fresh = (at: number) => Date.now() / 1000 - at < 120;
      if (rows.some((r) => r.status.kind === "waiting" || (r.status.kind === "sending" && fresh(r.item.at)))) return 1_500;
      return rows.some((r) => r.status.kind !== "returned") ? 15_000 : false;
    },
    queryFn: async () => {
      const items = loadSealed(address!);
      if (items.length === 0) return [];
      const keys = items.map((p) => sealKeyOf({ payer: address!, id: BigInt(p.id), amount: BigInt(p.amount) }, p.seal));
      const states = await client!.readContract({ address: SEALED_PAY_ADDRESS, abi: sealedPayAbi, functionName: "statesOf", args: [keys] });
      const now = Math.floor(Date.now() / 1000);
      return items.map((item, i) => {
        const status: SealedStatus = sealedStatus(states[i]!, now);
        settleSealed(address!, item, status, now);
        return { item, status };
      });
    },
  });
  return { me: address, rows: q.data ?? [], refetch: q.refetch };
}

/** The payer's own way out, once the time to open has passed. */
export function useTakeBack() {
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");
  return {
    state,
    takeBack: async (p: SealedItem) => {
      setState("busy");
      try {
        await writeContractAsync({
          address: SEALED_PAY_ADDRESS,
          abi: sealedPayAbi,
          functionName: "refund",
          args: [address!, BigInt(p.id), BigInt(p.amount), p.seal],
        });
        setState("idle");
      } catch {
        setState("error");
      }
    },
  };
}
