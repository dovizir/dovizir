"use client";

import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { getChainId, reservePoolAbi, type Hex } from "@dovizir/sdk";
import { followSent, forgetSent, rememberedSent, rememberSent, sentKey } from "@/lib/v1d/sent";
import { pendingAction, sendAs } from "@/lib/embedded/pending";
import { useAddresses } from "./use-addresses";

/**
 * Sarraf side of the on-ramp: ReservePool.issue(customer, amount) sends the
 * desk's held hawala to the customer. Called from the order console
 * once the Sarraf has verified the fiat receipt. Waits for the receipt so the
 * indexer can link the resulting Issued event and close the order (SETTLED).
 *
 * The contract knows no order, so a repeat would pay twice: what was sent for
 * `orderId` is remembered, also once it is done, and issue() goes on with it.
 * Only one that did not go through is forgotten.
 */
export function useIssue(orderId: string) {
  const { address } = useAccount();
  const t = useTranslations("v1d");
  const { addresses, deployed } = useAddresses();
  const publicClient = usePublicClient();
  const { writeContractAsync, isPending } = useWriteContract();
  const key = address ? sentKey(getChainId(), address, `issue.${orderId}`) : null;

  async function issue(customer: Hex, amount: bigint): Promise<Hex> {
    if (!deployed || !publicClient || !key) throw new Error("Contracts not deployed");
    let sent = rememberedSent(key);
    if (sent?.done) return sent.hash;
    if (!sent) {
      const req = { address: addresses.reservePool, abi: reservePoolAbi, functionName: "issue", args: [customer, amount] } as const;
      const hash = await sendAs(req, { action: key, remembered: true }, () => writeContractAsync(req));
      sent = { hash, at: Date.now() };
      rememberSent(key, sent);
    }
    const { hash } = sent;
    const r = await followSent(publicClient, sent, {
      learned: (s) => void (rememberedSent(key)?.hash === s.hash && rememberSent(key, s)),
    });
    if (r.end === "done") {
      rememberSent(key, { ...sent, hash: r.hash, done: true });
      return r.hash;
    }
    forgetSent(key, hash);
    throw new Error(t(r.end === "refused" ? "txRefused" : r.end === "cancelled" ? "txCancelled" : "txUnknown"));
  }

  return { issue, isPending, sent: !!key && (!!rememberedSent(key) || !!pendingAction(address!, key)) };
}
