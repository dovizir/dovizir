"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { zeroAddress } from "viem";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { useMySarraf, usePendingRecovery } from "@/lib/v1c/hooks";
import { V1hRecoveryConsent } from "@/components/v1h-recovery-consent";
import { saveChoice } from "@/lib/v1h/recovery-choice";
import { useSarrafLabel } from "@/components/v1leave-sponsor-warning";

/**
 * The member's own recovery switch (RecoveryModule.setRecoverer). ON: the
 * sarraf can move the account to a new phone (after 72 h, cancellable). OFF:
 * nobody can, and turning it off also cancels a pending request (#79).
 * OFF means a lost phone is lost money, so it asks first (Cancel is the
 * default and Escape cancels); ON goes through the consent screen.
 */
export function V1cRecoveryChoice() {
  const t = useTranslations("v1c");
  const tc = useTranslations("common");
  const confirmRef = useRef<HTMLDialogElement>(null);
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const sarraf = useMySarraf();
  const { refetch: refetchPending } = usePendingRecovery();
  const { writeContractAsync } = useWriteContract();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [consent, setConsent] = useState(false);
  const q = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "recovererOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress, refetchInterval: 30_000 },
  });
  // Arriving from the home prompt (/security#recovery): bring the switch into view.
  const currentName = useSarrafLabel(q.data && q.data !== zeroAddress ? q.data : null);
  const ready = !!address && !!sarraf && q.data !== undefined;
  useEffect(() => {
    if (ready && window.location.hash === "#recovery") document.getElementById("recovery")?.scrollIntoView({ block: "center" });
  }, [ready]);
  if (!address || !sarraf || q.data === undefined) return null;
  const current = q.data;
  const on = current !== zeroAddress;

  async function set(to: `0x${string}`) {
    setBusy(true);
    setFailed(false);
    try {
      await writeContractAsync({ address: addresses.recoveryModule, abi: recoveryModuleAbi, functionName: "setRecoverer", args: [to] });
      saveChoice(address!, sarraf!, to === zeroAddress ? "off" : "on");
      await Promise.all([q.refetch(), refetchPending()]);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="recovery" className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card" data-testid="recovery-choice" data-on={on}>
      <h2 className="text-base font-medium text-foreground">{t("recoveryChoiceTitle")}</h2>
      <p className="text-sm text-muted">
        {on ? t("recoveryChoiceOn", { sarraf: `⁨${currentName}⁩` }) : t("recoveryChoiceOff")}
      </p>
      {failed && <p className="text-sm text-danger">{t("requestFailed")}</p>}
      <button
        type="button"
        disabled={busy}
        onClick={() => (on ? confirmRef.current?.showModal() : setConsent(true))}
        className={
          on
            ? "rounded-pill border border-danger py-sm text-sm font-medium text-danger disabled:opacity-50"
            : "rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
        }
      >
        {busy ? "…" : on ? t("recoveryTurnOff") : t("recoveryTurnOn")}
      </button>

      {consent && (
        <V1hRecoveryConsent
          sarraf={sarraf}
          onDone={() => {
            setConsent(false);
            void Promise.all([q.refetch(), refetchPending()]);
          }}
        />
      )}

      <dialog
        ref={confirmRef}
        role="alertdialog"
        aria-labelledby="recovery-off-title"
        aria-describedby="recovery-off-body"
        data-testid="recovery-off-confirm"
        className="m-auto w-[calc(100%_-_2rem)] max-w-[24rem] rounded-lg bg-surface p-xl text-foreground shadow-card backdrop:bg-black/50"
      >
        <h2 id="recovery-off-title" className="text-base font-bold text-danger">{t("recoveryOffConfirmTitle")}</h2>
        <p id="recovery-off-body" className="mt-sm text-sm text-foreground">{t("recoveryOffConfirmBody")}</p>
        <div className="mt-lg flex flex-col gap-sm">
          {/* Cancel first and focused: the safe choice is the default. */}
          <button
            type="button"
            autoFocus
            onClick={() => confirmRef.current?.close()}
            className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground"
          >
            {tc("cancel")}
          </button>
          <button
            type="button"
            onClick={() => {
              confirmRef.current?.close();
              void set(zeroAddress);
            }}
            className="rounded-pill border border-danger py-sm text-sm font-medium text-danger"
          >
            {t("recoveryOffConfirm")}
          </button>
        </div>
      </dialog>
    </section>
  );
}
