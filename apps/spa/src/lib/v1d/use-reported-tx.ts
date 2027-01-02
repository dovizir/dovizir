"use client";

/**
 * Money that moves in two steps: a transaction, then its report to the server.
 * When the second one fails the money has already moved, so its button must not
 * send it again. The hash is remembered per action (sent.ts) until the server
 * took the report or refused it for good; meanwhile send() only reports, and
 * the page does so by itself: when it opens, and every few seconds.
 */
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { getChainId, type Hex } from "@dovizir/sdk";
import { TomanError } from "@/lib/toman/api";
import { forgetSent, rememberedSent, sentKey } from "./sent";
import { useTx } from "./use-v1d";

const AGAIN_MS = 15_000;

/** The server read the report and will never take it: asking again changes nothing. */
export const refusedForGood = (e: unknown) => e instanceof TomanError && e.status >= 400 && e.status < 500 && ![401, 408, 425, 429].includes(e.status);

export function useReportedTx(
  action: string,
  report: (hash: Hex, note?: string) => Promise<unknown>,
  /** The server refused it for good: what was sent is forgotten, and the person is told. */
  onRefused?: (e: unknown) => void,
) {
  const { address } = useAccount();
  const key = address ? sentKey(getChainId(), address, action) : null;
  const [, redraw] = useState(0);
  const tx = useTx(action, () => void tellQuietly(), true);
  const telling = useRef<Promise<void> | null>(null);

  async function tell(): Promise<void> {
    const sent = key && rememberedSent(key);
    if (!sent || !sent.done) return;
    try {
      await report(sent.hash, sent.note);
    } catch (e) {
      if (!refusedForGood(e)) throw e;
      forgetSent(key, sent.hash);
      onRefused?.(e);
      throw e;
    }
    forgetSent(key, sent.hash);
  }
  /** One at a time: the page's own try and a tap share it. */
  const again = () => (telling.current ??= tell().finally(() => ((telling.current = null), redraw((n) => n + 1))));
  const tellQuietly = () => again().catch(() => {});

  const unreported = !!key && !!rememberedSent(key)?.done;
  const latest = useRef(tellQuietly);
  latest.current = tellQuietly;
  useEffect(() => {
    if (!unreported) return;
    const id = setInterval(() => void latest.current(), AGAIN_MS);
    return () => clearInterval(id);
  }, [unreported]);

  /** Sends and reports; with an earlier one still unreported, only reports that one. False: nothing was sent. */
  async function send(req: Parameters<typeof tx.send>[0], note?: string): Promise<boolean> {
    if (!(await tx.send(req, note))) return false;
    await again();
    return true;
  }
  return {
    state: tx.state,
    send,
    again,
    reset: tx.reset,
    /** Sent, and the server does not know it yet: offer "finish", never the sending. */
    unreported,
    /** On its way, over, or nobody knows: the same thing must not be sent again from here. */
    locked: tx.state.status === "pending" || tx.state.status === "done" || !!tx.state.unknown,
  };
}
