"use client";

import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import type { Address, Hex } from "viem";
import { paymentsLeft, tankAbi, tankLevel, tankSwapAbi, type TankLevel } from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";

export interface Tank {
  /** The network's coin held for this sarraf (wei). */
  balance: bigint;
  /** Its value at the exchange's spot price (USDT, 6 decimals); null without a swap. */
  value: bigint | null;
  payments: number;
  level: TankLevel;
  /** The swap used to add from USDT; null when top-up is off. */
  swap: Address | null;
}

/** A sarraf's tank in the paymaster, live. */
export function useTank(sarraf: Hex | undefined) {
  const { v1 } = useAddresses();
  const pc = usePublicClient();
  const paymaster = v1.paymaster;
  const on = BigInt(paymaster) !== 0n;
  return useQuery<Tank>({
    queryKey: ["tank", sarraf],
    enabled: on && !!sarraf && !!pc,
    refetchInterval: 10_000,
    queryFn: async () => {
      const [balance, swapAddress, block] = await Promise.all([
        pc!.readContract({ address: paymaster, abi: tankAbi, functionName: "tankOf", args: [sarraf!] }),
        pc!.readContract({ address: paymaster, abi: tankAbi, functionName: "topUpSwap" }),
        pc!.getBlock(),
      ]);
      const swap = BigInt(swapAddress) === 0n ? null : swapAddress;
      const value = swap
        ? await pc!.readContract({ address: swap, abi: tankSwapAbi, functionName: "quoteCeloToUsdt", args: [balance] })
        : null;
      const payments = paymentsLeft(balance, block.baseFeePerGas ?? 0n);
      return { balance, value, payments, level: tankLevel(payments), swap };
    },
  });
}
