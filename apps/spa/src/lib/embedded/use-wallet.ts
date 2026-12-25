"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount, useConnect, useDisconnect, useConfig } from "wagmi";
import type { Hex } from "viem";
import {
  clearEmbeddedWallet,
  getJoinedSarraf,
  captureJoinSarraf,
} from "./account";
import { INDEXER_URL } from "@/lib/indexer";

/**
 * The one hook the UI uses for the embedded wallet. Wraps wagmi so the rest of
 * the app never sees "connect" semantics — a Dovizir user just HAS a wallet.
 *   · create(): mint the embedded wallet + connect (first run)
 *   · reset():  wipe it (PoC affordance / device handoff)
 *   · joinedSarraf: the Sarraf this user onboarded through
 */
export function useDovizirWallet() {
  const { address, isConnected } = useAccount();
  const { connectAsync, isPending } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const config = useConfig();

  const embedded = config.connectors.find((c) => c.id === "dovizir-embedded");

  const create = useCallback(async () => {
    if (!embedded) throw new Error("embedded connector missing");
    await connectAsync({ connector: embedded });
  }, [connectAsync, embedded]);

  const reset = useCallback(async () => {
    await disconnectAsync().catch(() => {});
    clearEmbeddedWallet();
  }, [disconnectAsync]);

  return {
    address: address as Hex | undefined,
    isReady: isConnected,
    isPending,
    create,
    reset,
    joinedSarraf: getJoinedSarraf(),
  };
}

/**
 * Records the Sarraf a customer arrives through (?sarraf=<slug> on any entry
 * link/QR), so their IOU tranche + sponsored gas bind to that Sarraf. Mount
 * once near the app root. False while the link is still being looked up.
 */
export function useCaptureJoinSarraf(): boolean {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    void captureJoinSarraf(window.location.search, (slug) =>
      fetch(`${INDEXER_URL}/sarraf-slug/${slug}`, { signal: AbortSignal.timeout(10_000) })
        .then((r) => (r.ok ? (r.json() as Promise<{ address: Hex }>) : null))
        .then((j) => j?.address ?? null),
    )
      .catch(() => undefined) // unreachable: join without the invite, or reopen the link
      .finally(() => setDone(true));
  }, []);
  return done;
}
