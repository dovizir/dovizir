"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, useReadContract } from "wagmi";
import { iouTokenAbi, trancheId, type Hex } from "@dovizir/sdk";
import { useAddresses } from "./use-addresses";
import { useSarraf } from "./use-sarraf";
import { useCourierReserved } from "@/lib/courier/reserve";
import { indexer } from "@/lib/indexer";

export interface TrancheBalance {
  sarraf: Hex;
  id: bigint;
  balance: bigint;
}

/**
 * Aggregated IOU balance: sums the holder's ERC-1155 balance across all known
 * sarraf tranches into the ONE number wallets show — tranches are an accounting
 * detail users never see. The list is the env's, the own sarraf and the
 * indexer's certified ones: an account that just moved is nobody's member yet,
 * and its hawala must still show.
 *
 * v1.1 courier: `total` and `byTranche` are SPENDABLE balances — the chain's
 * minus unsettled offline notes this phone signed (lib/courier/reserve.ts),
 * so home, send, pay and redeem can never spend promised money. `onchain`
 * keeps the raw chain balances (the offline snapshot needs those).
 */
export function useIouBalance() {
  const { address } = useAccount();
  const { addresses, knownSarrafs, deployed } = useAddresses();
  const { sarraf: ownSarraf } = useSarraf();

  const certified = useQuery({
    queryKey: ["certified-sarrafs"],
    queryFn: ({ signal }) => indexer.certifiedSarrafs(signal),
    enabled: deployed && !!address,
    staleTime: 60_000,
    retry: 1,
  }).data?.sarrafs;

  const sarrafs = useMemo(() => {
    // Lower-cased: the sources differ in checksum case, and a tranche counted twice doubles the balance.
    const set = new Set(knownSarrafs.map((s) => s.toLowerCase() as Hex));
    if (ownSarraf) set.add(ownSarraf.toLowerCase() as Hex);
    for (const s of certified ?? []) set.add(s.address.toLowerCase() as Hex);
    return [...set];
  }, [knownSarrafs, ownSarraf, certified]);

  const query = useReadContract({
    address: addresses.iouToken,
    abi: iouTokenAbi,
    functionName: "balanceOfBatch",
    args: address
      ? [sarrafs.map(() => address), sarrafs.map((s) => trancheId(s))]
      : undefined,
    // Poll: a cash-in issued at the counter must appear while the customer
    // watches (a live chain takes seconds; one eth_call per 5 s is cheap).
    query: { enabled: deployed && !!address && sarrafs.length > 0, refetchInterval: 5_000 },
  });

  const onchain: TrancheBalance[] = useMemo(() => {
    if (!query.data) return [];
    return sarrafs
      .map((sarraf, i) => ({
        sarraf,
        id: trancheId(sarraf),
        balance: query.data[i] ?? 0n,
      }))
      .filter((t) => t.balance > 0n)
      .sort((a, b) => (b.balance > a.balance ? 1 : -1));
  }, [query.data, sarrafs]);

  const reserved = useCourierReserved(address);
  const byTranche: TrancheBalance[] = useMemo(() => {
    if (reserved.size === 0) return onchain;
    return onchain
      .map((t) => {
        const r = reserved.get(t.id.toString()) ?? 0n;
        return { ...t, balance: t.balance > r ? t.balance - r : 0n };
      })
      .filter((t) => t.balance > 0n)
      .sort((a, b) => (b.balance > a.balance ? 1 : -1));
  }, [onchain, reserved]);

  const total = useMemo(
    () => byTranche.reduce((sum, t) => sum + t.balance, 0n),
    [byTranche],
  );
  const onchainTotal = useMemo(() => onchain.reduce((sum, t) => sum + t.balance, 0n), [onchain]);

  return {
    /** The one aggregated number shown to the user: spendable (chain minus unsettled offline notes). */
    total,
    /** Per-tranche spendable detail (largest first) for spend routing. */
    byTranche,
    /** Raw chain balances, before offline-note reservations. */
    onchain,
    /** Held for unsettled offline notes (0 with courier mode off). */
    reservedTotal: onchainTotal - total,
    isLoading: query.isLoading,
    /** A fresh chain read (not an error / offline fallback). */
    isSuccess: query.isSuccess,
    refetch: query.refetch,
  };
}
