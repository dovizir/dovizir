"use client";

import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import type { Address, Hex } from "viem";
import { paymentsLeft, tankAbi, tankLevel, tankSwapAbi, type TankLevel } from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";

export interface Tank {
  /** The network's coin held for this sarraf (wei). */
  balance: bigint;
  /** Of it, the part bought with deposit charges: pays fees, cannot be taken back. */
  locked: bigint;
  /** What can be taken back. */
  withdrawable: bigint;
  /** Value of the locked part (USDT); null without a swap. */
  lockedValue: bigint | null;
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
      const tank = { address: paymaster, abi: tankAbi } as const;
      const [balance, lockedRaw, withdrawable, spendable, swapAddress, block] = await Promise.all([
        pc!.readContract({ ...tank, functionName: "tankOf", args: [sarraf!] }),
        pc!.readContract({ ...tank, functionName: "lockedOf", args: [sarraf!] }),
        pc!.readContract({ ...tank, functionName: "withdrawable", args: [sarraf!] }),
        pc!.readContract({ ...tank, functionName: "spendable", args: [sarraf!] }),
        pc!.readContract({ ...tank, functionName: "topUpSwap" }),
        pc!.getBlock(),
      ]);
      const locked = lockedRaw < balance ? lockedRaw : balance;
      const swap = BigInt(swapAddress) === 0n ? null : swapAddress;
      const usdtValue = (amount: bigint) =>
        swap
          ? pc!.readContract({ address: swap, abi: tankSwapAbi, functionName: "quoteCeloToUsdt", args: [amount] })
          : Promise.resolve(null);
      const [value, lockedValue] = await Promise.all([usdtValue(balance), usdtValue(locked)]);
      // Payments are what ordinary ops can use: not the reserve held back.
      const payments = paymentsLeft(spendable, block.baseFeePerGas ?? 0n);
      return { balance, locked, withdrawable, lockedValue, value, payments, level: tankLevel(payments), swap };
    },
  });
}
