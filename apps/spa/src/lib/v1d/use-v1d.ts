"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useWriteContract, useSignTypedData } from "wagmi";
import { isAddress, type Abi, type Hex } from "viem";
import { buildDeskAccessTypedData, getChainId, getProtocolGuard } from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { INDEXER_URL } from "@/lib/indexer";
import { scrub } from "@/lib/directory";
import type { JoinRow } from "@/lib/v1h/verify-join";
import { finish } from "@/lib/embedded/send";
import { pendingAction, pendingOps, replaceable, sendAs } from "@/lib/embedded/pending";
import { sponsorMessage, unconfirmed, wentBefore } from "@/lib/embedded/sponsor-message";
import { followSent, forgetSent, LATE_MS, rememberedSent, rememberSent, sentKey, type Sent } from "./sent";

export const fmt6 = (v: bigint) =>
  (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Parse a pasted address, or a JSON/QR payload containing an `account`/`address` field. */
export function parseAccount(raw: string): Hex | null {
  const s = raw.trim();
  if (isAddress(s)) return s as Hex;
  try {
    const j = JSON.parse(s);
    const a = j.account ?? j.address;
    if (typeof a === "string" && isAddress(a)) return a as Hex;
  } catch {
    /* not json */
  }
  const m = s.match(/0x[0-9a-fA-F]{40}/);
  return m ? (m[0] as Hex) : null;
}

export type TxState = {
  status: "idle" | "pending" | "done" | "error";
  /** With "pending": it is sent, and can no longer be taken back here. */
  hash?: Hex;
  /** Sent, and taking longer than usual. */
  late?: boolean;
  error?: string;
  /** `error` is a whole sentence in the reader's language. */
  plain?: boolean;
  /** With "error": handed to the network, and nobody knows how it ended. It must not be offered again. */
  unknown?: boolean;
};

/** An end that already has its words. `shown`: this page still shows that transaction. */
class Ended extends Error {
  constructor(words: string, readonly shown: boolean) {
    super(words);
  }
}

/**
 * One write at a time with visible state: wallet prompt -> mined -> done/error.
 * Once there is a hash it stays "pending" until the chain says how that
 * transaction ended, however long it takes (sent.ts).
 *
 * `keep` names an action to remember: after a reload it is still pending, and
 * send() refuses a second one meanwhile. `onKept` runs when one that was
 * picked up again is done. `hold`: it stays remembered once it is done, for a
 * step that comes after it (use-reported-tx.ts), and send() answers with it
 * instead of sending again, until that step forgets it.
 */
export function useTx(keep?: string, onKept?: () => void, hold = false) {
  const publicClient = usePublicClient();
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const t = useTranslations("v1d");
  const [state, setState] = useState<TxState>({ status: "idle" });
  const key = keep && address ? sentKey(getChainId(), address, keep) : null;
  /** What is being waited for here, and shown. */
  const following = useRef<{ hash: Hex; key: string | null } | null>(null);
  /** Whose state this is. */
  const shownKey = useRef(key);

  async function follow(sent: Sent, k: string | null, onDone?: () => void): Promise<Hex> {
    const here = { hash: sent.hash, key: k };
    following.current = here;
    const mine = () => following.current === here;
    setState({ status: "pending", hash: sent.hash, late: Date.now() - sent.at > LATE_MS });
    const r = await followSent(publicClient!, sent, {
      late: () => mine() && setState({ status: "pending", hash: sent.hash, late: true }),
      learned: k ? (s) => void (rememberedSent(k)?.hash === s.hash && rememberSent(k, s)) : undefined,
    });
    if (k && hold && r.end === "done") rememberSent(k, { ...sent, hash: r.hash, done: true });
    else if (k) forgetSent(k, sent.hash);
    const shown = mine();
    if (shown) following.current = null;
    if (r.end === "done") {
      if (shown) {
        setState({ status: "done", hash: r.hash });
        onDone?.();
      }
      return r.hash;
    }
    throw new Ended(t(r.end === "refused" ? "txRefused" : r.end === "cancelled" ? "txCancelled" : "txUnknown"), shown);
  }

  function fail(e: unknown) {
    if (e instanceof Ended && !e.shown) return;
    // viem calls anything our connector throws "unknown": its own words are in `details`.
    if (unconfirmed(e)) return setState({ status: "error", error: sponsorMessage("unconfirmed"), plain: true, unknown: true });
    if (wentBefore(e)) return setState({ status: "error", error: sponsorMessage("earlier"), plain: true });
    const err = e as { shortMessage?: string; details?: string; message: string };
    const msg = (err.shortMessage?.startsWith("An unknown RPC error") && err.details) || err.shortMessage || err.message;
    setState({ status: "error", error: scrub(msg).slice(0, 240), plain: e instanceof Ended });
  }

  /** One sent before a reload, or from another tab. */
  function pickUp(k: string, sent: Sent) {
    if (following.current?.hash === sent.hash) return;
    follow(sent, k, onKept).catch(fail);
  }

  /** One that a phone account signed (pending.ts) and whose transaction nobody here has seen yet. True: there is one. */
  function pickUpSigned(k: string): boolean {
    const op = address && pendingAction(address, k);
    if (!op) return false;
    if (following.current?.hash === op.hash) return true;
    const here = { hash: op.hash, key: k };
    following.current = here;
    setState({ status: "pending", hash: op.hash, late: true });
    finish(address, op).then(
      (tx) => {
        if (following.current !== here) return;
        following.current = null;
        if (tx) pickUp(k, rememberedSent(k) ?? { hash: tx, at: op.at, ...(op.note ? { note: op.note } : {}) });
        // Still remembered: it has no end time and may still run. It can be sent again, in its place.
        else setState({ status: "error", error: sponsorMessage(pendingOps(address).some((x) => x.hash === op.hash) ? "unconfirmed" : "ended"), plain: true });
      },
      (e) => {
        if (following.current !== here) return;
        following.current = null;
        fail(e);
      },
    );
    return true;
  }

  useEffect(() => {
    // Another account, order or sarraf in the same form: what is shown belongs to the one before.
    if (shownKey.current !== key) {
      shownKey.current = key;
      following.current = null;
      setState({ status: "idle" });
    }
    const sent = key ? rememberedSent(key) : null;
    if (sent?.done) onKept?.();
    else if (sent && publicClient) pickUp(key!, sent);
    else if (key && publicClient) pickUpSigned(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, !publicClient]);

  async function send(req: { address: Hex; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint; chainId?: number }, note?: string) {
    const before = key ? rememberedSent(key) : null;
    if (before?.done) return before.hash;
    if (before) {
      pickUp(key!, before);
      return undefined;
    }
    const signed = key && address ? pendingAction(address, key) : undefined;
    // One that may wait for ever is not waited for: the new one takes its place, and only one can run.
    if (signed && !replaceable(signed) && pickUpSigned(key!)) return undefined;
    setState({ status: "pending" });
    try {
      const write = () => writeContractAsync(req as never);
      const hash = await (key ? sendAs(req, { action: key, note, remembered: true }, write) : write());
      // It may be an earlier one of this action, kept with its own note.
      const earlier = key ? rememberedSent(key) : null;
      const sent: Sent = earlier?.hash === hash ? earlier : { hash, at: Date.now(), ...(note ? { note } : {}) };
      if (key) rememberSent(key, sent);
      return await follow(sent, key);
    } catch (e) {
      fail(e);
      return undefined;
    }
  }
  /** Clears what an ended one said; one that is remembered and still on its way stays. */
  const reset = () => {
    if (!(keep && following.current)) setState({ status: "idle" });
  };
  return { state, send, reset };
}

/** Desk access signature, cached ~9 minutes in memory (server TTL is 10). */
let cached: { sarraf: string; at: number; issuedAt: string; signature: Hex } | null = null;

export function useDeskQueue() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();

  async function call(dismiss?: string): Promise<(JoinRow & { createdAt: number })[]> {
    if (!address) throw new Error("not connected");
    const nowS = Math.floor(Date.now() / 1000);
    // A dismiss consumes its signature server-side: always sign afresh for one.
    if (dismiss || !cached || cached.sarraf !== address || nowS - Number(cached.issuedAt) > 540) {
      const typed = buildDeskAccessTypedData({ sarraf: address, purpose: "members-queue", issuedAt: BigInt(nowS) }, getChainId(), getProtocolGuard());
      const signature = await signTypedDataAsync(typed as never);
      cached = { sarraf: address, at: nowS, issuedAt: String(nowS), signature };
    }
    const res = await fetch(`${INDEXER_URL}/members/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access: { sarraf: address, purpose: "members-queue", issuedAt: cached.issuedAt },
        signature: cached.signature,
        ...(dismiss ? { dismiss } : {}),
      }),
    });
    if (!res.ok) {
      cached = null;
      throw new Error(`queue ${res.status}`);
    }
    return (await res.json()).requests;
  }
  return { call };
}

export function useV1() {
  const { addresses, v1 } = useAddresses();
  return { ...addresses, ...v1 };
}
