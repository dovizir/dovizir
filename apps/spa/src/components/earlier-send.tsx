"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { isSendingHere, lookAt, type Earlier } from "@/lib/embedded/send";
import { pendingOps } from "@/lib/embedded/pending";

const ASK_MS = 5_000;
/** One whose end the chain cannot tell now. */
const ASK_UNKNOWN_MS = 60_000;

/**
 * Something this account sent before the page was opened (or in another tab),
 * whose end was not seen: says so on every screen, goes on asking the chain,
 * and then says how it ended. Without it a closed page looks as if nothing had
 * been sent. What this page sends itself is shown where it was sent.
 */
export async function askEarlier(me: Address): Promise<Earlier | null> {
  const ops = pendingOps(me).filter((op) => !op.refused);
  if (!ops.length || isSendingHere(me)) return null;
  let shown: Earlier | null = null;
  for (const op of ops) {
    const now = await lookAt(me, op);
    // One that may still run matters more than one that is over.
    if (shown === null || now === "waiting" || now === "unknown") shown = now;
  }
  return shown;
}

export function EarlierSend() {
  const t = useTranslations("v1d");
  const tc = useTranslations("v1c");
  const { address } = useAccount();
  const [shown, setShown] = useState<Earlier | null>(null);
  const [read, setRead] = useState(false);

  useEffect(() => {
    setShown(null);
    setRead(false);
    if (!address) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const now = await askEarlier(address);
      if (gone) return;
      // Nothing left to ask about: the last answer stays until it was read or something new is sent, which says for itself.
      setShown((before) => now ?? (!isSendingHere(address) && (before === "done" || before === "ended") ? before : null));
      timer = setTimeout(ask, now === "unknown" ? ASK_UNKNOWN_MS : ASK_MS);
    };
    void ask();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [address]);

  if (!shown || read) return null;
  const words = { waiting: "txLate", unknown: "txUnknown", done: "earlierDone", ended: "earlierEnded" } as const;
  return (
    <div role="status" data-testid="earlier-send" data-state={shown} className="flex items-start justify-between gap-md rounded-md bg-surface-alt p-md text-sm text-foreground">
      <p>{t(words[shown])}</p>
      {shown !== "waiting" ? (
        <button type="button" className="tap-link shrink-0 text-primary underline" onClick={() => (shown === "unknown" ? setRead(true) : setShown(null))}>
          {tc("close")}
        </button>
      ) : null}
    </div>
  );
}
