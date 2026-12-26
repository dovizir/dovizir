"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, useWriteContract } from "wagmi";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { usePendingRecovery } from "@/lib/v1c/hooks";

/** Prominent warning when someone has started a recovery on THIS account. */
export function V1cRecoveryBanner() {
  const t = useTranslations("v1c");
  const locale = useLocale();
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const tr = useTranslations("recovery");
  const { pending, readyAt, dovizir, refetch } = usePendingRecovery();
  const { writeContractAsync } = useWriteContract();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Opened from the "recovery started" notification (/recovery#cancel-recovery):
  // bring the cancel action into view and focus it.
  useEffect(() => {
    if (pending && window.location.hash === "#cancel-recovery") {
      cancelRef.current?.scrollIntoView({ block: "center" });
      cancelRef.current?.focus();
    }
  }, [pending]);
  if (!pending || !address) return null;

  async function cancel() {
    setBusy(true);
    setError(false);
    try {
      await writeContractAsync({ address: addresses.recoveryModule, abi: recoveryModuleAbi, functionName: "cancel", args: [address!] });
      await refetch();
    } catch (e) {
      // The member sees "try again"; the reason goes to the console for support.
      console.error("[recovery] veto failed:", (e as Error)?.message ?? e);
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="cancel-recovery" role="alert" className="flex flex-col gap-sm rounded-lg border-2 border-danger bg-danger/10 p-lg">
      <h2 className="text-base font-bold text-danger">{t("recoveryBannerTitle")}</h2>
      <p className="text-sm text-foreground">
        {dovizir
          ? tr("pendingDovizir", { when: new Date(readyAt * 1000).toLocaleString(locale) })
          : t("recoveryBannerBody", { when: new Date(readyAt * 1000).toLocaleString(locale) })}
      </p>
      {error && <p className="text-xs text-danger">{t("requestFailed")}</p>}
      <button
        ref={cancelRef}
        type="button"
        onClick={cancel}
        disabled={busy}
        className="rounded-pill bg-danger py-md text-sm font-bold text-white disabled:opacity-50"
      >
        {busy ? "…" : t("recoveryCancel")}
      </button>
    </section>
  );
}
