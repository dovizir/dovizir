"use client";

import { useAccount, useReadContract } from "wagmi";
import { zeroAddress } from "viem";
import { useEffect } from "react";
import { setSponsoredPin } from "@/lib/embedded/account";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi as dovizirRequestAbi } from "@dovizir/sdk";
import { memberReadAbi, recoveryModuleAbi } from "./abis";
import { useDovizirWallet } from "@/lib/embedded/use-wallet";
// @ts-expect-error — plain-JS module, tested standalone (sponsor-check.test.mjs)
import { checkSponsor } from "@/lib/onboarding/sponsor-check.mjs";

/** Is the connected account an approved member? Polls every 5s until true. */
export function useIsMember() {
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const enabled = !!address && addresses.memberRegistry !== zeroAddress;
  const q = useReadContract({
    address: addresses.memberRegistry,
    abi: memberReadAbi,
    functionName: "isMember",
    args: address ? [address] : undefined,
    query: { enabled, refetchInterval: (query) => (query.state.data ? false : 5000) },
  });
  // Without a deployment/account we cannot gate anything: treat as member.
  return { isMember: enabled ? q.data === true : true, loading: enabled && q.isLoading, enabled };
}

/**
 * The on-chain sponsor against the sarraf whose invite this device accepted.
 * "mismatch" = another sarraf added this account first (joining needs no
 * consent on chain): warn, and never opt that sarraf in to recovery.
 */
export function useSponsorCheck() {
  const sponsor = useMySarraf();
  const { joinedSarraf } = useDovizirWallet();
  const status = checkSponsor({ sponsor, invited: joinedSarraf }) as "pending" | "match" | "mismatch" | "unknown";
  return { status, sponsor, invited: joinedSarraf };
}

export function useMySarraf() {
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const q = useReadContract({
    address: addresses.memberRegistry,
    abi: memberReadAbi,
    functionName: "sarrafOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.memberRegistry !== zeroAddress },
  });
  // Pin/unpin the device's invite (captureJoinSarraf) on a real chain answer only.
  useEffect(() => {
    if (q.data) setSponsoredPin(q.data !== zeroAddress);
  }, [q.data]);
  return q.data && q.data !== zeroAddress ? q.data : undefined;
}

/** A recovery pending on THIS account (not yet started executing). */
export function usePendingRecovery() {
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const q = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "requestOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress, refetchInterval: 30_000 },
  });
  const d = useReadContract({
    address: addresses.recoveryModule,
    abi: dovizirRequestAbi,
    functionName: "dovizirRequestOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress, refetchInterval: 30_000 },
  });
  const live = (r: { readyAt: bigint; started: boolean } | undefined) =>
    r && r.readyAt !== 0n && !r.started ? Number(r.readyAt) : 0;
  const sarraf = live(q.data);
  const dovizir = live(d.data);
  return {
    pending: !!(sarraf || dovizir),
    /** The earlier of the two that are pending. */
    readyAt: sarraf && dovizir ? Math.min(sarraf, dovizir) : sarraf || dovizir,
    dovizir: !!dovizir,
    refetch: () => Promise.all([q.refetch(), d.refetch()]),
  };
}
