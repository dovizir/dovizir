"use client";

import { useState } from "react";
import { useAccount, usePublicClient, useSignTypedData, useWriteContract } from "wagmi";
import {
  buildTransferAuthorization,
  getChainId,
  iouTokenAbi,
  type Hex,
  type TransferAuthorization,
} from "@dovizir/sdk";
import type { OrderRecord } from "@/lib/ramp";
import { sendAs } from "@/lib/embedded/pending";
import { rememberedSent, rememberSent, sentKey } from "@/lib/v1d/sent";
import { useAddresses } from "./use-addresses";
import { useIouBalance, type TrancheBalance } from "./use-iou-balance";

export interface SignedAuthorization {
  authorization: TransferAuthorization;
  signature: Hex;
}

/** Largest tranche that alone covers the amount (M2: single-tranche sends). */
function pickTranche(byTranche: TrancheBalance[], amount: bigint) {
  return byTranche.find((t) => t.balance >= amount);
}

/**
 * Send IOU two ways:
 *  - direct: safeTransferFrom from the connected wallet, on-chain now;
 *  - courier: sign an EIP-3009-style authorization (frozen AuthLib domain)
 *    that ANY relayer can submit via transferWithAuthorization — the seam the
 *    gas-sponsored zero-fee UX plugs into.
 */
export function useSend() {
  const { address } = useAccount();
  const publicClient = usePublicClient();
  const { addresses, deployed } = useAddresses();
  const { byTranche } = useIouBalance();
  const { writeContractAsync, isPending: isSending } = useWriteContract();
  const { signTypedDataAsync, isPending: isSigning } = useSignTypedData();
  const [signed, setSigned] = useState<SignedAuthorization | null>(null);

  function requireTranche(amount: bigint) {
    if (!deployed) throw new Error("Contracts not deployed");
    if (!address) throw new Error("Not connected");
    const tranche = pickTranche(byTranche, amount);
    if (!tranche) throw new Error("insufficient");
    return tranche;
  }

  /** Direct on-chain transfer. `action`: the sent.ts key it is for. */
  async function sendDirect(to: Hex, amount: bigint, action?: string) {
    const tranche = requireTranche(amount);
    const req = { address: addresses.iouToken, abi: iouTokenAbi, functionName: "safeTransferFrom", args: [address!, to, tranche.id, amount, "0x"] } as const;
    const write = () => writeContractAsync(req);
    return action ? sendAs(req, { action, remembered: true }, write) : write();
  }

  /**
   * Cash-out: the transfer, then its report. Once the transfer has a hash it is
   * remembered for this order, and trying again only reports it. It stays
   * remembered after the report: the page may still show the order as unpaid.
   */
  async function sendForOrder(o: OrderRecord, report: (txHash: Hex) => Promise<unknown>) {
    const key = sentKey(getChainId(), address!, `order.${o.id}`);
    let hash = rememberedSent(key)?.hash;
    // Refused by the chain: nothing moved, so it may be sent again.
    if (hash && (await publicClient?.getTransactionReceipt({ hash }).catch(() => null))?.status === "reverted") hash = undefined;
    if (!hash) {
      hash = await sendDirect(o.sarraf as Hex, BigInt(o.usdtAmount), key);
      rememberSent(key, { hash, at: Date.now() });
    }
    await report(hash);
  }

  /** Courier path, step 1: sign the offline authorization. */
  async function signCourierAuthorization(to: Hex, amount: bigint) {
    const tranche = requireTranche(amount);
    const typedData = buildTransferAuthorization({
      iouToken: addresses.iouToken,
      from: address!,
      to,
      id: tranche.id,
      amount,
    });
    const signature = await signTypedDataAsync(typedData);
    const result: SignedAuthorization = {
      authorization: typedData.message,
      signature,
    };
    setSigned(result);
    return result;
  }

  /** Courier path, step 2: relay (callable by anyone, incl. the sender). */
  async function relayAuthorization({ authorization: a, signature }: SignedAuthorization) {
    if (!deployed) throw new Error("Contracts not deployed");
    return writeContractAsync({
      address: addresses.iouToken,
      abi: iouTokenAbi,
      functionName: "transferWithAuthorization",
      args: [a.from, a.to, a.id, a.amount, a.validAfter, a.validBefore, a.nonce, signature],
    });
  }

  return {
    sendDirect,
    sendForOrder,
    signCourierAuthorization,
    relayAuthorization,
    signed,
    clearSigned: () => setSigned(null),
    isSending,
    isSigning,
  };
}
