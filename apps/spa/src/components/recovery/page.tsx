"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, useReadContract } from "wagmi";
import { zeroAddress } from "viem";
import { V1cRecoveryBanner } from "@/components/v1c-recovery-banner";
import { V1cRecoveryChoice } from "@/components/v1c-recovery-choice";
import { V1cOwnAddress } from "@/components/v1c-own-address";
import { V1hDevices } from "@/components/v1h-devices";
import { PushToggle } from "@/components/push-toggle";
import { Method, card, outline } from "./ui";
import { WordsCard } from "./words";
import { DovizirCard } from "./dovizir";
import { HardwareCard } from "./hardware";
import { LostPhone } from "./lost-phone";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryModuleAbi } from "@/lib/v1c/abis";
import { useMySarraf } from "@/lib/v1c/hooks";

/** A second passkey is a spare device. */
function SpareCard({ audience }: { audience: "customer" | "desk" }) {
  const t = useTranslations("recovery");
  const [open, setOpen] = useState(false);
  const [passkeys, setPasskeys] = useState(0);
  return (
    <Method id="spare" title={t("spareTitle")} state={passkeys >= 2 ? "on" : "off"} what={t("spareWhat")} risk={t("spareRisk")}>
      <button type="button" className={outline} aria-expanded={open} data-testid="spare-manage" onClick={() => setOpen((o) => !o)}>
        {t("spareManage")}
      </button>
      {/* Always mounted: it counts the passkeys, and its own warnings guard adding one. */}
      <div className={open ? "flex flex-col gap-lg" : "hidden"}>
        <V1hDevices onPasskeys={setPasskeys} desk={audience === "desk"} />
      </div>
    </Method>
  );
}

function SarrafCard({ audience }: { audience: "customer" | "desk" }) {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const sarraf = useMySarraf();
  const q = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "recovererOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && addresses.recoveryModule !== zeroAddress, refetchInterval: 15_000 },
  });
  const desk = audience === "desk";
  return (
    <Method id="sarraf" title={t("sarrafTitle")} state={desk ? "none" : q.data && q.data !== zeroAddress ? "on" : "off"} what={t("sarrafWhat")} risk={t("sarrafRisk")}>
      {desk ? <p className="text-sm text-muted">{t("sarrafDesk")}</p> : sarraf ? <V1cRecoveryChoice /> : <p className="text-sm text-muted">{t("needsSarraf")}</p>}
    </Method>
  );
}

/**
 * Every way back into an account, on one screen, each with its state and its
 * risk before it can be switched on.
 */
export function RecoveryPage({ audience }: { audience: "customer" | "desk" }) {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const [other, setOther] = useState(false);
  return (
    <div className="flex flex-col gap-xl" data-testid="recovery-page">
      {/* The desk layout already shows it on every screen. */}
      {audience === "customer" && <V1cRecoveryBanner />}
      <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
      {!address ? (
        <>
          <p className="text-sm text-foreground">{t("lostIntro")}</p>
          <LostPhone audience={audience} />
        </>
      ) : (
        <>
          <p className="text-sm text-foreground">{t("intro")}</p>
          <p className="rounded-md bg-surface-alt p-md text-sm text-muted">{t("recoveryRemoves")}</p>
          <PushToggle />
          <WordsCard audience={audience} />
          <SpareCard audience={audience} />
          <SarrafCard audience={audience} />
          <DovizirCard audience={audience} />
          {audience === "desk" ? (
            <HardwareCard />
          ) : (
            <Method id="hardware" title={t("hardwareTitle")} state="none" what={t("hardwareWhat")} risk={t("hardwareRisk")}>
              <p className="text-sm text-muted">{t("hardwareDeskOnly")}</p>
            </Method>
          )}
          <section className={card}>
            <button type="button" className={outline} data-testid="lost-toggle" aria-expanded={other} onClick={() => setOther((o) => !o)}>
              {t("lostToggle")}
            </button>
          </section>
          {other && <LostPhone audience={audience} />}
          {audience === "customer" && <V1cOwnAddress />}
        </>
      )}
    </div>
  );
}
