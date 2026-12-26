"use client";

import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient } from "wagmi";
import { parseAbi, zeroAddress, type Address } from "viem";
import { holdingAbi, NO_WORDS_LIMIT, recoveryModuleAbi } from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";

const ownerAbi = parseAbi(["function isOwnerAddress(address account) view returns (bool)"]);

export interface BackupState {
  hasWords: boolean;
  wordsKey: Address | null;
  hardwareKey: Address | null;
  /** The registered hardware wallet is still an owner. */
  hardwareOn: boolean;
  dovizirOn: boolean;
  balance: bigint;
  /** 1,000 or more: the words may not be removed. */
  atLimit: boolean;
}

/** What is switched on for this account, read from the chain. */
export function useBackupState() {
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const module = addresses.recoveryModule;
  return useQuery({
    queryKey: ["recovery-state", address],
    enabled: !!address && !!client && module !== zeroAddress,
    refetchInterval: 15_000,
    queryFn: async (): Promise<BackupState> => {
      const me = address!;
      const at = { address: module, abi: recoveryModuleAbi } as const;
      const [hasWords, words, hardware, dovizirOn, balance, code] = await Promise.all([
        client!.readContract({ ...at, functionName: "hasRecoveryWords", args: [me] }),
        client!.readContract({ ...at, functionName: "backupKeyOf", args: [me, 1] }),
        client!.readContract({ ...at, functionName: "backupKeyOf", args: [me, 2] }),
        client!.readContract({ ...at, functionName: "dovizirRecoveryOf", args: [me] }),
        client!.readContract({ address: addresses.iouToken, abi: holdingAbi, functionName: "totalBalanceOf", args: [me] }),
        client!.getCode({ address: me }),
      ]);
      const key = (k: Address) => (k === zeroAddress ? null : k);
      const hardwareOn =
        !!key(hardware) && !!code && code !== "0x" &&
        (await client!.readContract({ address: me, abi: ownerAbi, functionName: "isOwnerAddress", args: [hardware] }));
      return {
        hasWords,
        wordsKey: key(words),
        hardwareKey: key(hardware),
        hardwareOn,
        dovizirOn,
        balance,
        atLimit: balance >= NO_WORDS_LIMIT,
      };
    },
  });
}

/**
 * Would sending `amount` to `to` be refused because `to` has no recovery words?
 * The one thing said about the recipient: never their balance. `amount` is what
 * the payer is about to send.
 */
export function useRecipientBlocked(to: Address | null | undefined, amount: bigint) {
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const q = useQuery({
    queryKey: ["can-receive", to, amount.toString()],
    enabled: !!to && amount > 0n && !!client && addresses.iouToken !== zeroAddress,
    staleTime: 0,
    refetchInterval: 15_000,
    queryFn: () =>
      client!.readContract({ address: addresses.iouToken, abi: holdingAbi, functionName: "canReceive", args: [to!, amount] }),
  });
  return q.data === false;
}
