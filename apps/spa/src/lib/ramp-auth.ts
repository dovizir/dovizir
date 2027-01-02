"use client";

import { useAccount, useSignTypedData, useConfig } from "wagmi";
import { whenConnected } from "@/lib/connected";
import {
  buildRampActionTypedData,
  buildRampSessionTypedData,
  buildShopMarkTypedData,
  getChainId,
  getProtocolGuard,
  RAMP_AUTH_TTL_SECONDS,
  rampBankPayload,
  type RampAuthAction,
} from "@dovizir/sdk";
import type { Hex } from "viem";
import { ramp, type RampAuth } from "./ramp";
import { INDEXER_URL, setShopMark } from "./indexer";
import { rampSessionFor, setRampSession } from "./ramp-session";

// One sign-in at a time across every component, and no re-prompt loop: a
// declined prompt is not asked again for DECLINE_COOLDOWN_S (polls fail quietly).
let inflight: Promise<void> | null = null;
let declined: { party: string; at: number } | null = null;
const DECLINE_COOLDOWN_S = 60;

/**
 * Read session for the ramp's private reads (orders, RFQs, receipt links):
 * ONE signature buys a 30-minute bearer token (sdk/auth.ts RampSession).
 * Wrap polling reads; the first call prompts, the rest reuse the token.
 *
 *   const session = useRampSession();
 *   useQuery({ queryFn: () => session.wrap(() => ramp.getOrder(id)) });
 */
export function useRampSession() {
  const { address } = useAccount();
  const config = useConfig();
  const { signTypedDataAsync } = useSignTypedData();

  /** `tapped`: the person asked for it with a button, so a prompt closed a moment ago is shown again. */
  async function ensure(tapped = false): Promise<void> {
    if (!address) throw new Error("not connected");
    if (rampSessionFor(address)) return;
    const nowS = Math.floor(Date.now() / 1000);
    if (!tapped && declined && declined.party === address && nowS - declined.at < DECLINE_COOLDOWN_S)
      throw new Error("sign-in declined");
    inflight ??= (async () => {
      try {
        // Not a refusal: a wallet that is still reconnecting throws instead of asking.
        await whenConnected(config);
        const post = async (path: string, body: unknown) => {
          const res = await fetch(`${INDEXER_URL}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          if (!res.ok) throw new Error(`session ${res.status}`);
          return res.json();
        };
        const { nonce } = (await post("/session/challenge", {})) as { nonce: string };
        const typed = buildRampSessionTypedData({ party: address, purpose: "ramp-read", nonce }, getChainId(), getProtocolGuard());
        let signature: Hex;
        try {
          signature = await signTypedDataAsync(typed as never);
        } catch (e) {
          declined = { party: address, at: Math.floor(Date.now() / 1000) };
          throw e;
        }
        const s = (await post("/session", { party: address, nonce, signature })) as { token: string; expiresAt: number };
        setRampSession({ party: address, token: s.token, exp: s.expiresAt });
        declined = null;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    ensure,
    wrap: async <T,>(read: () => Promise<T>): Promise<T> => {
      await ensure();
      return read();
    },
  };
}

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
      getProtocolGuard(),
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
        // A live read session opens it without another prompt.
        const url = await ramp.receiptLink(
          receiptId,
          rampSessionFor(address) ? undefined : await authorize(orderId, "read-receipt", receiptId),
        );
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
    const signature = await signTypedDataAsync(buildShopMarkTypedData(mark, getChainId(), getProtocolGuard()) as never);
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
