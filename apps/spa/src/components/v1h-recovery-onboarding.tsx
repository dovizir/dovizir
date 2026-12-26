"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import { parseAbiItem, zeroAddress } from "viem";
import { V1hRecoveryConsent } from "@/components/v1h-recovery-consent";
import { WordsStep, postponedWords } from "@/components/recovery/words";
import { useBackupState } from "@/lib/recovery/state";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { INDEXER_URL } from "@/lib/indexer";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { useSponsorCheck } from "@/lib/v1c/hooks";
import { everSetRecoverer } from "@/lib/v1c/recovery-opt";
import { loadChoice } from "@/lib/v1h/recovery-choice";
// @ts-expect-error — plain-JS module, tested standalone (sponsor-check.test.mjs)
import { mayOptInRecovery } from "@/lib/onboarding/sponsor-check.mjs";

/**
 * The last onboarding step, shown once the desk has approved the member: the
 * explicit recovery choice. Only for the sarraf whose invite this device
 * accepted (never one that added the account unasked, F4), and only for an
 * account that never set or cleared a recoverer.
 */
export function V1hRecoveryOnboarding() {
  const [wordsAsked, setWordsAsked] = useState(false);
  const words = useBackupState().data?.hasWords;
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const { status, sponsor, invited } = useSponsorCheck();
  const [closed, setClosed] = useState(false);
  // Stays open through the alerts step, after recovererOf has changed.
  const [asking, setAsking] = useState<`0x${string}` | null>(null);
  const recoverer = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "recovererOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress },
  });
  const eligible =
    !!address && !!sponsor && status === "match" && mayOptInRecovery({ sponsor, invited }) &&
    recoverer.data === zeroAddress && loadChoice(address, sponsor) === null;
  const never = useQuery({
    queryKey: ["recovery-never", address, sponsor],
    enabled: eligible && !!client,
    gcTime: 0,
    refetchInterval: (q) => (q.state.data === null ? 5000 : false),
    queryFn: async () => {
      const ever = await everSetRecoverer({
        module: addresses.recoveryModule,
        indexed: async () => {
          const res = await fetch(`${INDEXER_URL}/recovery/history/${address}`, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) throw new Error(`indexer ${res.status}`);
          return res.json();
        },
        head: () => client!.getBlockNumber({ cacheTime: 0 }),
        logs: async (fromBlock, toBlock) =>
          (await client!.getLogs({
            address: addresses.recoveryModule,
            event: parseAbiItem("event RecovererSet(address indexed account, address indexed sarraf)"),
            args: { account: address },
            fromBlock,
            toBlock,
          })).length,
      });
      return ever === null ? null : !ever;
    },
  }).data;
  if (eligible && never === true && !asking) setAsking(sponsor);

  // The twelve words are the registration step; the sarraf question waits for it.
  const settled = words === true || wordsAsked || (!!address && postponedWords(address));
  if (!settled) return <WordsStep audience="customer" onSettled={() => setWordsAsked(true)} />;
  if (!asking || closed) return null;
  return <V1hRecoveryConsent sarraf={asking} onDone={() => setClosed(true)} />;
}
