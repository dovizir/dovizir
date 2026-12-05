"use client";

import { useMemo } from "react";
import { getAddresses, getKnownSarrafs, isDeployed, ZERO_ADDRESS, type Hex } from "@dovizir/sdk";

const v1addr = (v?: string): Hex =>
  (v && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : ZERO_ADDRESS) as Hex;

/** Deployment config for the client tree (zero addresses until deployed). */
export function useAddresses() {
  return useMemo(() => {
    const base = getAddresses();
    const zero = "0x0000000000000000000000000000000000000000" as const;
    const pick = (v: string | undefined) => (/^0x[0-9a-fA-F]{40}$/.test(v ?? "") ? (v as `0x${string}`) : zero);
    const addresses = {
      ...base,
      handleRegistry: pick(process.env.NEXT_PUBLIC_HANDLE_REGISTRY_ADDRESS),
      recoveryModule: pick(process.env.NEXT_PUBLIC_RECOVERY_MODULE_ADDRESS),
    };
    return {
      addresses,
      knownSarrafs: getKnownSarrafs(),
      v1: {
        protocolGuard: v1addr(process.env.NEXT_PUBLIC_PROTOCOL_GUARD_ADDRESS),
        recoveryModule: v1addr(process.env.NEXT_PUBLIC_RECOVERY_MODULE_ADDRESS),
        kycRegistry: v1addr(process.env.NEXT_PUBLIC_KYC_REGISTRY_ADDRESS),
        paymaster: v1addr(process.env.NEXT_PUBLIC_PAYMASTER_ADDRESS),
        maintainer: v1addr(process.env.NEXT_PUBLIC_MAINTAINER_ADDRESS),
      },
      deployed: isDeployed(addresses),
    };
  }, []);
}
