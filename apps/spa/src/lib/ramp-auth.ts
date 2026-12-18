"use client";

import { useAccount, useSignTypedData } from "wagmi";
import {
  buildRampActionTypedData,
  buildShopMarkTypedData,
  getChainId,
  RAMP_AUTH_TTL_SECONDS,
  rampBankPayload,
  type RampAuthAction,
} from "@dovizir/sdk";
import type { Hex } from "viem";
import { ramp, type RampAuth } from "./ramp";
import { setShopMark } from "./indexer";

/**
 * Signs RampAction authorisations (sdk/auth.ts) for the indexer's order
 * endpoints. Each signature names ONE order, ONE action and what is asserted
 * (bank text, receipt sha256, tx hash), expires in 5 minutes and is accepted
 * once. Works for passkey smart accounts and EOAs alike (ERC-1271/6492).
 *
 *   const sign = useRampAuth();
 *   await ramp.confirmOrder(id, { as, txHash, auth: await sign.confirm(id, txHash) });
 */
export function useRampAuth() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();

  async function authorize(orderId: string, action: RampAuthAction, payload: string): Promise<RampAuth> {
    if (!address) throw new Error("not connected");
    const expiresAt = Math.floor(Date.now() / 1000) + RAMP_AUTH_TTL_SECONDS;
    const typed = buildRampActionTypedData(
      { party: address, orderId, action, payload, expiresAt: BigInt(expiresAt) },
      getChainId(),
    );
    const signature = await signTypedDataAsync(typed as never);
    return { party: address, expiresAt, signature };
  }

  return {
    bank: (orderId: string, b: { sarrafBank?: string; customerBank?: string }) =>
      authorize(orderId, "bank", rampBankPayload(b)),
    receipt: async (orderId: string, dataBase64: string) =>
      authorize(orderId, "receipt", await sha256Base64(dataBase64)),
    iouSent: (orderId: string, txHash: string) => authorize(orderId, "iou-sent", txHash.toLowerCase()),
    confirm: (orderId: string, txHash?: string) => authorize(orderId, "confirm", txHash?.toLowerCase() ?? ""),
    reject: (orderId: string) => authorize(orderId, "reject", ""),
    /**
     * Open a receipt in a new tab through a signed, 5-minute link. The tab is
     * opened BEFORE the wallet prompt so popup blockers allow it.
     */
    openReceipt: async (orderId: string, receiptId: string) => {
      const w = window.open("", "_blank");
      if (w) w.opener = null;
      try {
        const url = await ramp.receiptLink(receiptId, await authorize(orderId, "read-receipt", receiptId));
        if (w) w.location.href = url;
        else window.location.href = url;
      } catch (e) {
        w?.close();
        throw e;
      }
    },
  };
}

/**
 * Desk: record (or clear) the "shop" mark of one of its members on the
 * indexer, so it survives a browser change. The indexer accepts it only if
 * the member's on-chain sarraf is the signer.
 */
export function useShopMark() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  return async (member: Hex, shop = true) => {
    if (!address) throw new Error("not connected");
    const issuedAt = Math.floor(Date.now() / 1000);
    const mark = { sarraf: address, member, shop, issuedAt: BigInt(issuedAt) };
    const signature = await signTypedDataAsync(buildShopMarkTypedData(mark, getChainId()) as never);
    return setShopMark({ mark: { ...mark, issuedAt }, signature });
  };
}

/** "0x" + sha256 of the decoded bytes: what the indexer hashes on upload. */
export async function sha256Base64(dataBase64: string): Promise<Hex> {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `0x${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
