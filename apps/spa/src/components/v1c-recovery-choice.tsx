"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { zeroAddress } from "viem";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { useMySarraf, usePendingRecovery } from "@/lib/v1c/hooks";
import { clearRecoveryOptedOut, markRecoveryOptedOut } from "@/lib/v1c/recovery-opt";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * The member's own recovery switch (RecoveryModule.setRecoverer). ON: the
 * sarraf can move the account to a new phone (after 72 h, cancellable). OFF:
 * nobody can, and turning it off also cancels a pending request (#79).
 * OFF means a lost phone is lost money, so it asks first (Cancel is the
 * default and Escape cancels); ON needs no confirmation.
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
  const q = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "recovererOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress, refetchInterval: 30_000 },
  });
  if (!address || !sarraf || q.data === undefined) return null;
  const current = q.data;
  const on = current !== zeroAddress;

  async function set(to: `0x${string}`) {
    setBusy(true);
    setFailed(false);
    // Persist the choice BEFORE the write: the connector must not batch an
    // automatic opt-in into this (or any later) op while the member is off.
    if (to === zeroAddress) markRecoveryOptedOut(address!);
    try {
      await writeContractAsync({ address: addresses.recoveryModule, abi: recoveryModuleAbi, functionName: "setRecoverer", args: [to] });
      if (to !== zeroAddress) clearRecoveryOptedOut(address!);
      await Promise.all([q.refetch(), refetchPending()]);
    } catch {
      if (to === zeroAddress) clearRecoveryOptedOut(address!); // still on: the chain did not change
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card" data-testid="recovery-choice" data-on={on}>
      <h2 className="text-base font-medium text-foreground">{t("recoveryChoiceTitle")}</h2>
      <p className="text-sm text-muted">
        {on ? t("recoveryChoiceOn", { sarraf: `⁦${short(current)}⁩` }) : t("recoveryChoiceOff")}
      </p>
      {failed && <p className="text-sm text-danger">{t("requestFailed")}</p>}
      <button
        type="button"
        disabled={busy}
        onClick={() => (on ? confirmRef.current?.showModal() : set(sarraf))}
        className={
          on
            ? "rounded-pill border border-danger py-sm text-sm font-medium text-danger disabled:opacity-50"
            : "rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
        }
      >
        {busy ? "…" : on ? t("recoveryTurnOff") : t("recoveryTurnOn")}
      </button>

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
