"use client";

import { useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useTranslations } from "next-intl";
import { useAccount, useWriteContract } from "wagmi";
import { QrCode } from "@/components/notes/qr-code";
import { V1cScanner } from "@/components/v1c-scanner";
import { V1cRecoveryBanner } from "@/components/v1c-recovery-banner";
import { V1leaveSponsorWarning } from "@/components/v1leave-sponsor-warning";
import { V1leaveSection } from "@/components/v1leave-section";
import { smartWalletOwnerAbi } from "@/lib/v1c/abis";
import { createPendingDeviceKey, encodeDeviceKey, parseDeviceKey, peekPendingDeviceKey } from "@/lib/v1c/device-key";
import { linkExistingAccount } from "@/lib/embedded/passkey";
import { PushToggle } from "@/components/push-toggle";
import { V1cRecoveryChoice } from "@/components/v1c-recovery-choice";

const card = "flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card";
const btn = "rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50";

export default function SecurityPage() {
  const t = useTranslations("v1c");
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const [newKey, setNewKey] = useState(peekPendingDeviceKey);
  const [creating, setCreating] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);
  const [pasted, setPasted] = useState("");
  const [scanning, setScanning] = useState(false);
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "error">("idle");

  const parsed = pasted ? parseDeviceKey(pasted) : null;
  const [linkAddr, setLinkAddr] = useState("");
  const [linkState, setLinkState] = useState<"idle" | "busy" | "notyet" | "error">("idle");
  async function link() {
    setLinkState("busy");
    try {
      await linkExistingAccount(linkAddr.trim() as `0x${string}`);
      window.location.assign("/"); // reconnect as the linked account
    } catch (e) {
      setLinkState((e as Error).message === "not-an-owner-yet" ? "notyet" : "error");
    }
  }

  async function createKey() {
    setCreating(true);
    setCreateFailed(false);
    try {
      setNewKey(await createPendingDeviceKey());
    } catch {
      setCreateFailed(true);
    } finally {
      setCreating(false);
    }
  }

  async function addDevice() {
    if (!parsed || !address) return;
    setStatus("busy");
    try {
      // Self-call on our own account: the paymaster allows exactly this.
      await writeContractAsync({ address, abi: smartWalletOwnerAbi, functionName: "addOwnerPublicKey", args: [parsed.x, parsed.y] });
      setStatus("done");
      setPasted("");
    } catch {
      setStatus("error");
    }
  }

  return (
    <div className="flex flex-col gap-xl">
      <V1cRecoveryBanner />
      <V1leaveSponsorWarning showLink={false} />
      <h1 className="text-xl font-medium text-foreground">{t("securityTitle")}</h1>

      <PushToggle />

      <section className={card}>
        <h2 className="text-base font-medium text-foreground">{t("addDeviceTitle")}</h2>
        <p className="text-sm text-muted">{t("addDeviceBody")}</p>
        {scanning ? (
          <V1cScanner
            onResult={(txt) => {
              setPasted(txt);
              setScanning(false);
            }}
            onClose={() => setScanning(false)}
          />
        ) : (
          <button type="button" onClick={() => setScanning(true)} className="rounded-pill border border-primary py-sm text-sm font-medium text-primary">
            {t("scanQr")}
          </button>
        )}
        <textarea
          dir="ltr"
          rows={3}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
          placeholder="dvzkey:0x…:0x…"
          className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-xs text-foreground outline-none focus:border-focus"
        />
        {pasted && !parsed && <p className="text-xs text-danger">{t("badKey")}</p>}
        {status === "done" && <p className="rounded-md bg-success/10 p-md text-sm text-success">{t("deviceAdded")}</p>}
        {status === "error" && <p className="text-sm text-danger">{t("requestFailed")}</p>}
        <button type="button" className={btn} disabled={!parsed || !address || status === "busy"} onClick={addDevice}>
          {status === "busy" ? "…" : t("addDevice")}
        </button>
      </section>

      <section className={card}>
        <h2 className="text-base font-medium text-foreground">{t("newPhoneTitle")}</h2>
        <p className="text-sm text-muted">{t("newPhoneBody")}</p>
        {!newKey ? (
          <>
            {createFailed && <p className="text-sm text-danger">{t("requestFailed")}</p>}
            <button type="button" className={btn} onClick={createKey} disabled={creating}>
              {creating ? "…" : t("createKey")}
            </button>
          </>
        ) : (
          <div className="flex flex-col items-center gap-md">
            <QrCode value={encodeDeviceKey(newKey)} size={220} />
            <p className="break-all text-xs text-muted" dir="ltr">{encodeDeviceKey(newKey)}</p>
            <div className="flex w-full flex-col gap-sm border-t border-border pt-md">
              <p className="text-sm text-muted">{t("linkBody")}</p>
              <input
                dir="ltr"
                value={linkAddr}
                onChange={(e) => setLinkAddr(e.target.value)}
                placeholder="0x…"
                className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-xs text-foreground outline-none focus:border-focus"
              />
              {linkState === "notyet" && <p className="text-sm text-danger">{t("linkNotYet")}</p>}
              {linkState === "error" && <p className="text-sm text-danger">{t("requestFailed")}</p>}
              <button type="button" className={btn} onClick={link}
                disabled={!/^0x[0-9a-fA-F]{40}$/.test(linkAddr.trim()) || linkState === "busy"}>
                {linkState === "busy" ? "…" : t("linkButton")}
              </button>
            </div>
          </div>
        )}
      </section>

      <V1cRecoveryChoice />

      <section className={card}>
        <div className="flex items-center justify-between gap-md">
          <h2 className="text-base font-medium text-foreground">{t("lostTitle")}</h2>
          <HelpLink audience="customer" article="lostPhone" />
        </div>
        <p className="text-sm text-muted">{t("lostBody")}</p>
      </section>

      <V1leaveSection />
    </div>
  );
}
