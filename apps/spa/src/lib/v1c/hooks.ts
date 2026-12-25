"use client";

import { useAccount, useReadContract } from "wagmi";
import { zeroAddress } from "viem";
import { useEffect } from "react";
import { setSponsoredPin } from "@/lib/embedded/account";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { handleRegistryAbi, memberReadAbi, recoveryModuleAbi } from "./abis";
import { isAddr } from "./pay-link";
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

export function useMyHandle() {
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const q = useReadContract({
    address: addresses.handleRegistry,
    abi: handleRegistryAbi,
    functionName: "handleOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.handleRegistry !== zeroAddress },
  });
  return { handle: q.data || "", loading: q.isLoading, refetch: q.refetch, enabled: addresses.handleRegistry !== zeroAddress };
}

/** Resolve "0x…" or "@handle" to an address. state: idle | resolving | found | notFound */
export function useResolveTarget(input: string) {
  const { addresses } = useAddresses();
  const v = input.trim();
  const isHandle = v.startsWith("@") && v.length > 1;
  const q = useReadContract({
    address: addresses.handleRegistry,
    abi: handleRegistryAbi,
    functionName: "resolve",
    args: [v.slice(1).toLowerCase()],
    query: { enabled: isHandle && addresses.handleRegistry !== zeroAddress },
  });
  if (isAddr(v)) return { state: "found" as const, address: v };
  if (!isHandle) return { state: "idle" as const, address: undefined };
  if (q.isLoading) return { state: "resolving" as const, address: undefined };
  if (!q.data || q.data === zeroAddress) return { state: "notFound" as const, address: undefined };
  return { state: "found" as const, address: q.data };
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
  const r = q.data;
  const pending = !!r && r.readyAt !== 0n && !r.started;
  return { pending, readyAt: r ? Number(r.readyAt) : 0, refetch: q.refetch };
}
