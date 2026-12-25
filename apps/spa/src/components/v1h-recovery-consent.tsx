"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { FullScreen } from "@/components/v1h-full-screen";
import { PushToggle } from "@/components/push-toggle";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { saveChoice } from "@/lib/v1h/recovery-choice";

const primary = "rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50";
const secondary = "rounded-pill border border-primary py-md text-sm font-bold text-primary disabled:opacity-50";

/**
 * The only way recovery is switched on: the member reads what it means and
 * picks. Neither answer is preselected. After "on", alerts are asked for
 * right away, because a recovery warning nobody sees protects nobody.
 */
export function V1hRecoveryConsent({ sarraf, onDone }: { sarraf: `0x${string}`; onDone: () => void }) {
  const t = useTranslations("v1h");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const [step, setStep] = useState<"choose" | "alerts">("choose");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [alertsOn, setAlertsOn] = useState(false);

  async function turnOn() {
    if (!address) return;
    setBusy(true);
    setFailed(false);
    try {
      const hash = await writeContractAsync({ address: addresses.recoveryModule, abi: recoveryModuleAbi, functionName: "setRecoverer", args: [sarraf] });
      await client!.waitForTransactionReceipt({ hash });
      saveChoice(address, sarraf, "on");
      setStep("alerts");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  function keepOff() {
    if (address) saveChoice(address, sarraf, "off");
    onDone();
  }

  if (step === "alerts")
    return (
      <FullScreen key="alerts" testid="recovery-alerts" labelledBy="recovery-alerts-title">
        <h1 id="recovery-alerts-title" className="font-heading text-2xl font-extrabold text-primary">{t("alertsTitle")}</h1>
        <p className="rounded-md bg-danger/10 p-lg text-sm font-semibold text-foreground">{t("alertsBody")}</p>
        <PushToggle onState={(s) => setAlertsOn(s === "on")} />
        <button type="button" onClick={onDone} className={`mt-auto ${alertsOn ? primary : secondary}`}>
          {alertsOn ? t("alertsDone") : t("alertsSkip")}
        </button>
      </FullScreen>
    );

  return (
    <FullScreen key="choose" testid="recovery-consent" labelledBy="recovery-consent-title">
      <h1 id="recovery-consent-title" className="font-heading text-2xl font-extrabold text-primary">{t("consentTitle")}</h1>
      <section className="flex flex-col gap-sm rounded-lg border-2 border-danger bg-surface p-lg">
        <h2 className="text-base font-bold text-foreground">{t("consentOnTitle")}</h2>
        <p className="text-sm text-foreground">{t("consentOnBody")}</p>
      </section>
      <section className="flex flex-col gap-sm rounded-lg border border-border bg-surface p-lg">
        <h2 className="text-base font-bold text-foreground">{t("consentOffTitle")}</h2>
        <p className="text-sm text-foreground">{t("consentOffBody")}</p>
      </section>
      <p className="text-sm text-muted">{t("consentLater")}</p>
      {failed && <p className="text-sm text-danger">{t("failed")}</p>}
      <div className="mt-auto flex flex-col gap-sm">
        <button type="button" disabled={busy} onClick={turnOn} className={secondary}>{busy ? "…" : t("consentTurnOn")}</button>
        <button type="button" disabled={busy} onClick={keepOff} className={secondary}>{t("consentKeepOff")}</button>
      </div>
    </FullScreen>
  );
}
