"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, useReadContract } from "wagmi";
import { iouTokenAbi, trancheId, type Hex } from "@dovizir/sdk";
import { useAddresses } from "./use-addresses";
import { useSarraf } from "./use-sarraf";
import { indexer } from "@/lib/indexer";

export interface TrancheBalance {
  sarraf: Hex;
  id: bigint;
  balance: bigint;
}

/**
 * The sarrafs whose hawala this account may hold, lower-cased: the env's, the
 * own sarraf and the indexer's certified ones. An account that just moved is
 * nobody's member yet, and its hawala must still show.
 */
export function useSarrafList(): Hex[] {
  const { address } = useAccount();
  const { knownSarrafs, deployed } = useAddresses();
  const { sarraf: ownSarraf } = useSarraf();

  const certified = useQuery({
    queryKey: ["certified-sarrafs"],
    queryFn: ({ signal }) => indexer.certifiedSarrafs(signal),
    enabled: deployed && !!address,
    staleTime: 60_000,
    retry: 1,
  }).data?.sarrafs;

  return useMemo(() => {
    // Lower-cased: the sources differ in checksum case, and a tranche counted twice doubles the balance.
    const set = new Set(knownSarrafs.map((s) => s.toLowerCase() as Hex));
    if (ownSarraf) set.add(ownSarraf.toLowerCase() as Hex);
    for (const s of certified ?? []) set.add(s.address.toLowerCase() as Hex);
    return [...set];
  }, [knownSarrafs, ownSarraf, certified]);
}

/**
 * Aggregated IOU balance: sums the holder's ERC-1155 balance across all known
 * sarraf tranches into the ONE number wallets show — tranches are an accounting
 * detail users never see.
 */
export function useIouBalance() {
  const { address } = useAccount();
  const { addresses, deployed } = useAddresses();
  const sarrafs = useSarrafList();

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

  const byTranche: TrancheBalance[] = useMemo(() => {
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

  const total = useMemo(
    () => byTranche.reduce((sum, t) => sum + t.balance, 0n),
    [byTranche],
  );

  return {
    /** The one aggregated number shown to the user. */
    total,
    /** Per-tranche detail (largest first) for spend routing. */
    byTranche,
    isLoading: query.isLoading,
    /** The balance was read: an empty holding is then a real zero, not a failed read. */
    isKnown: query.data !== undefined,
    refetch: query.refetch,
  };
}
