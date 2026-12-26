"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { encodeFunctionData, type Address } from "viem";
import { BACKUP_KIND, recoveryModuleAbi } from "@dovizir/sdk";
import { Method, danger, outline, primary, useAction } from "./ui";
import { addBackupCalls, removeOwnerCalls } from "./words";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { sendBatch } from "@/lib/embedded/send";
import { connectHardware, hardwareProof, injectedWallet } from "@/lib/recovery/keys";
import { useBackupState } from "@/lib/recovery/state";

/** Desk only: addresses are shown here (never on a member or shop screen). */
export function HardwareCard() {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const state = useBackupState();
  const [found, setFound] = useState<Address | null>(null);
  const [understood, setUnderstood] = useState(false);
  const { busy, run, note } = useAction();
  const s = state.data;

  const connect = () => run(async () => setFound(await connectHardware()));
  const add = () =>
    run(async () => {
      const me = address!;
      // The device signs for THIS account: proof that it works and is yours.
      const proof = await hardwareProof(found!, me, addresses.recoveryModule);
      const drop = s?.hardwareKey && s.hardwareKey !== found ? await removeOwnerCalls(client!, me, s.hardwareKey) : [];
      await sendBatch([...drop, ...(await addBackupCalls(client!, me, addresses.recoveryModule, BACKUP_KIND.hardware, found!, proof))]);
      setFound(null);
      await state.refetch();
    });
  const remove = () =>
    run(async () => {
      await sendBatch([
        ...(await removeOwnerCalls(client!, address!, s!.hardwareKey!)),
        { to: addresses.recoveryModule, data: encodeFunctionData({ abi: recoveryModuleAbi, functionName: "setBackupKey", args: [BACKUP_KIND.hardware, "0x0000000000000000000000000000000000000000", "0x"] }) },
      ]);
      await state.refetch();
    });

  return (
    <Method id="hardware" title={t("hardwareTitle")} state={s?.hardwareOn ? "on" : "off"} what={t("hardwareWhat")} risk={t("hardwareRisk")}>
      {s?.hardwareKey && (
        <p className="text-sm text-foreground">
          {t("hardwareAddress")} <span dir="ltr" data-testid="hardware-address" className="break-all font-mono text-xs">{s.hardwareKey}</span>
        </p>
      )}
      {s?.hardwareKey && !s.hardwareOn && <p className="text-sm text-danger">{t("removedByRecovery")}</p>}
      {note}
      {s?.hardwareOn ? (
        <button type="button" className={danger} disabled={busy} onClick={remove}>{busy ? "…" : t("turnOff")}</button>
      ) : !injectedWallet() ? (
        <p className="text-sm text-muted">{t("hardwareNoWallet")}</p>
      ) : !found ? (
        <button type="button" className={outline} disabled={busy} onClick={connect}>{t("hardwareConnect")}</button>
      ) : (
        <>
          <p dir="ltr" className="break-all font-mono text-xs text-foreground">{found}</p>
          <label className="flex items-start gap-md text-sm font-medium text-foreground">
            <input type="checkbox" data-testid="hw-ack" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="mt-1 size-5 shrink-0" />
            {t("hardwareAck")}
          </label>
          <button type="button" className={primary} disabled={!understood || busy} onClick={add}>{busy ? "…" : t("hardwareAdd")}</button>
        </>
      )}
    </Method>
  );
}
