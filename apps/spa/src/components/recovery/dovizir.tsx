"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useSignTypedData, useWriteContract } from "wagmi";
import { zeroHash } from "viem";
import {
  buildRecoveryContactsTypedData,
  contactsDigest,
  getChainId,
  getProtocolGuard,
  normalizeEmail,
  normalizePhone,
  recoveryModuleAbi,
} from "@dovizir/sdk";
import { Method, danger, input, outline, primary, useAction } from "./ui";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { recoveryApi } from "@/lib/recovery/api";
import { useBackupState } from "@/lib/recovery/state";
import { useIsMember } from "@/lib/v1c/hooks";

export function ContactFields({ phone, email, onPhone, onEmail }: {
  phone: string;
  email: string;
  onPhone: (v: string) => void;
  onEmail: (v: string) => void;
}) {
  const t = useTranslations("recovery");
  return (
    <>
      <label className="flex flex-col gap-xs text-sm font-medium text-foreground">
        {t("phone")}
        <input dir="ltr" type="tel" inputMode="tel" autoComplete="tel" placeholder="+98…" data-testid="rec-phone" className={input} value={phone} onChange={(e) => onPhone(e.target.value)} />
      </label>
      <label className="flex flex-col gap-xs text-sm font-medium text-foreground">
        {t("email")}
        <input dir="ltr" type="email" autoComplete="email" data-testid="rec-email" className={input} value={email} onChange={(e) => onEmail(e.target.value)} />
      </label>
    </>
  );
}

export function CodeFields({ codes, onChange }: { codes: [string, string]; onChange: (c: [string, string]) => void }) {
  const t = useTranslations("recovery");
  const digits = (v: string) =>
    v.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/\D/g, "").slice(0, 6);
  return (
    <>
      {([0, 1] as const).map((i) => (
        <label key={i} className="flex flex-col gap-xs text-sm font-medium text-foreground">
          {i === 0 ? t("phoneCode") : t("emailCode")}
          <input
            dir="ltr" inputMode="numeric" autoComplete={i === 0 ? "one-time-code" : "off"}
            data-testid={i === 0 ? "rec-code-phone" : "rec-code-email"}
            className={`${input} text-center font-mono text-xl tracking-widest`}
            value={codes[i]}
            onChange={(e) => onChange(i === 0 ? [digits(e.target.value), codes[1]] : [codes[0], digits(e.target.value)])}
          />
        </label>
      ))}
    </>
  );
}

/** Dovizir recovery by phone and email: off until the owner accepts the risk. */
export function DovizirCard({ audience }: { audience: "customer" | "desk" }) {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const { writeContractAsync } = useWriteContract();
  const state = useBackupState();
  const { isMember } = useIsMember();
  const config = useQuery({ queryKey: ["recovery-config"], queryFn: recoveryApi.config, retry: 0 });
  const [open, setOpen] = useState(false);
  const [ack, setAck] = useState(false);
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [codes, setCodes] = useState<[string, string]>(["", ""]);
  const [saved, setSaved] = useState(false);
  const { busy, run, note } = useAction();
  const on = !!state.data?.dovizirOn;
  const available = !!config.data?.available;
  const can = audience === "desk" || isMember;
  const p = normalizePhone(phone);
  const m = normalizeEmail(email);

  async function signContacts(action: "set" | "remove", contacts: `0x${string}`) {
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await signTypedDataAsync(
      buildRecoveryContactsTypedData({ account: address!, action, contacts, issuedAt: BigInt(issuedAt) }, getChainId(), getProtocolGuard()) as never,
    );
    return { account: address!, issuedAt, signature };
  }
  async function setOnChain(value: boolean) {
    const hash = await writeContractAsync({ address: addresses.recoveryModule, abi: recoveryModuleAbi, functionName: "setDovizirRecovery", args: [value] });
    await client!.waitForTransactionReceipt({ hash });
    await state.refetch();
  }
  function close() {
    setOpen(false);
    setChallenge(null);
    setCodes(["", ""]);
    setAck(false);
  }

  const sendCodes = () =>
    run(async () => {
      const signed = await signContacts("set", contactsDigest(p!, m!));
      const r = await recoveryApi.contactsStart({ ...signed, phone: p, email: m });
      setChallenge(r.challenge);
    });
  const confirm = () =>
    run(async () => {
      await recoveryApi.contactsConfirm({ challenge, phone: p, email: m, phoneCode: codes[0], emailCode: codes[1] });
      if (!on) await setOnChain(true);
      setSaved(true);
      close();
    });
  // The chain switch first: it alone stops any recovery, server or no server.
  const turnOff = () =>
    run(async () => {
      await setOnChain(false);
      await recoveryApi.contactsRemove(await signContacts("remove", zeroHash)).catch(() => {});
      setSaved(false);
    });

  return (
    <Method id="dovizir" title={t("dovizirTitle")} state={on ? "on" : "off"} what={t("dovizirWhat")} risk={t("dovizirRisk")}>
      {config.data && !available && !on && <p className="text-sm text-muted">{t("dovizirUnavailable")}</p>}
      {saved && <p role="status" className="text-sm font-semibold text-success">{t("done")}</p>}
      {!can && <p className="text-sm text-muted">{t("needsSarraf")}</p>}
      {note}
      {!open ? (
        <>
          {available && (
            <button type="button" className={outline} disabled={!can || busy} onClick={() => { setOpen(true); setSaved(false); }}>
              {on ? t("changeContacts") : t("turnOn")}
            </button>
          )}
          {on && <button type="button" className={danger} disabled={busy} onClick={turnOff}>{busy ? "…" : t("turnOff")}</button>}
        </>
      ) : !challenge ? (
        <>
          <label className="flex items-start gap-md text-sm font-medium text-foreground">
            <input type="checkbox" data-testid="rec-ack" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-1 size-5 shrink-0" />
            {t("dovizirAck")}
          </label>
          {ack && <ContactFields phone={phone} email={email} onPhone={setPhone} onEmail={setEmail} />}
          <button type="button" className={primary} disabled={!ack || !p || !m || busy} onClick={sendCodes}>{busy ? "…" : t("sendCodes")}</button>
          <button type="button" className={outline} disabled={busy} onClick={close}>{t("cancel")}</button>
        </>
      ) : (
        <>
          <CodeFields codes={codes} onChange={setCodes} />
          <button type="button" className={primary} disabled={codes.some((c) => c.length !== 6) || busy} onClick={confirm}>{busy ? "…" : t("confirmCodes")}</button>
          <button type="button" className={outline} disabled={busy} onClick={close}>{t("cancel")}</button>
        </>
      )}
    </Method>
  );
}
