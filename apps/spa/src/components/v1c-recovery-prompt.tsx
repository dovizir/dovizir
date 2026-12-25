"use client";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import { parseAbiItem, zeroAddress } from "viem";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { useSponsorCheck } from "@/lib/v1c/hooks";
import { clearedByLeaving } from "@/lib/v1c/recovery-opt";
import { INDEXER_URL } from "@/lib/indexer";

const dismissKey = (a: string) => `dovizir.recovery.prompt.dismissed.${a.toLowerCase()}`;
const readDismissed = (a: string) => {
  try {
    return localStorage.getItem(dismissKey(a));
  } catch {
    return null;
  }
};

/**
 * Leaving a sarraf switches recovery off on chain, and the automatic opt-in
 * never runs twice. So a member with a new sarraf is asked to switch it on
 * again (on /security; nothing changes by itself). Never shown after the
 * member's own "off", nor for a sarraf the member did not choose. "Not now"
 * holds until a later leave clears recovery again.
 */
export function V1cRecoveryPrompt() {
  const t = useTranslations("v1c");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const { status, sponsor } = useSponsorCheck();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const recoverer = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "recovererOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress, refetchInterval: 30_000 },
  });
  const eligible = !!address && !!sponsor && status !== "mismatch" && recoverer.data === zeroAddress;
  const cleared = useQuery({
    queryKey: ["recovery-cleared", address, sponsor],
    enabled: eligible && !!client,
    gcTime: 0, // a remembered answer must not outlive an opt-in and a new opt-out
    queryFn: () =>
      clearedByLeaving({
        module: addresses.recoveryModule,
        indexed: async () => {
          const res = await fetch(`${INDEXER_URL}/recovery/history/${address}`, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) throw new Error(`indexer ${res.status}`);
          return res.json();
        },
        head: () => client!.getBlockNumber({ cacheTime: 0 }),
        tail: async (fromBlock, toBlock) => {
          const [sets, left] = await Promise.all([
            client!.getLogs({
              address: addresses.recoveryModule,
              event: parseAbiItem("event RecovererSet(address indexed account, address indexed sarraf)"),
              args: { account: address },
              fromBlock,
              toBlock,
            }),
            client!.getLogs({
              address: addresses.memberRegistry,
              event: parseAbiItem("event MemberLeft(address indexed member, address indexed sarraf, address indexed nextSarraf)"),
              args: { member: address },
              fromBlock,
              toBlock,
            }),
          ]);
          return {
            sets: sets.map((l) => ({ sarraf: l.args.sarraf as string, txHash: l.transactionHash as string })),
            leftTxs: left.map((l) => l.transactionHash as string),
          };
        },
      }),
  }).data;

  if (!eligible || !cleared || dismissed === cleared || readDismissed(address) === cleared) return null;

  function dismiss() {
    try {
      localStorage.setItem(dismissKey(address!), cleared!);
    } catch {
      /* private mode: dismissed for this view only */
    }
    setDismissed(cleared!);
  }

  return (
    <section data-testid="recovery-prompt" className="flex flex-col gap-sm rounded-lg border-2 border-primary bg-surface p-lg shadow-card">
      <h2 className="text-base font-bold text-foreground">{t("recoveryPromptTitle")}</h2>
      <p className="text-sm text-foreground">{t("recoveryPromptBody")}</p>
      <Link href="/security#recovery" className="rounded-pill bg-primary py-md text-center text-sm font-bold text-primary-foreground">
        {t("recoveryPromptCta")}
      </Link>
      <button type="button" onClick={dismiss} className="min-h-[44px] text-sm font-medium text-primary">
        {t("recoveryPromptDismiss")}
      </button>
    </section>
  );
}
