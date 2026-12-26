"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatIou, parseIou, type Hex } from "@dovizir/sdk";
import { AmountField } from "@/components/amount-field";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { V1cScanner } from "@/components/v1c-scanner";
import { QrCode } from "@/components/notes/qr-code";
import { OnlineBadge, useFormatDate } from "@/components/v11-courier";
import { V1hConfirmPayment } from "@/components/v1h-confirm-payment";
import { rememberPaid } from "@/lib/v1h/recipient";
import { CheckCode } from "@/components/check-code";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { parseCourierPayCode } from "@/lib/courier/pay-code";
import { parsePayInput } from "@/lib/v1c/pay-link";
import { getEmbeddedAccount } from "@/lib/embedded/account";
import { useCourierConfig, useCourierStore, useOfflineSync, useOnline } from "@/lib/courier/hooks";
import { availableByTranche, offlineSigner, pickTranche, totalAvailable } from "@/lib/courier/offline";
import { buildAuthorization, passkeySigner, signEoaNote, signPasskeyNote } from "@/lib/courier/sign";
import { noteKey, noteToLink, type CourierNote } from "@/lib/courier/codec";
import { putOutbox } from "@/lib/courier/store";

/** Payer, possibly offline: pick payee + amount, sign, hand over the QR. */
export default function CourierPayPage() {
  const t = useTranslations("v11courier");
  const tv = useTranslations("v1h");
  const online = useOnline();
  const cfg = useCourierConfig();
  const signer = useMemo(() => offlineSigner(), []);
  const { optedIn, snapshot } = useOfflineSync();
  const { outbox } = useCourierStore();
  const fmt = useFormatDate();
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [scanning, setScanning] = useState(false);
  const [state, setState] = useState<"idle" | "signing" | "error">("idle");
  const [note, setNote] = useState<CourierNote | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Offline, only the payee's own code names them; a @handle, phone or ~token is
  // looked up (online). Never a typed address.
  const scanned = parseCourierPayCode(to);
  const looked = useAccountInput(scanned || !online ? "" : to, { addresses: false });

  const avail = useMemo(() => availableByTranche(snapshot, outbox), [snapshot, outbox]);
  const total = totalAvailable(avail);
  const amt = (() => {
    try {
      return amount ? parseIou(amount) : 0n;
    } catch {
      return 0n;
    }
  })();
  const tranche = amt > 0n ? pickTranche(avail, amt) : null;
  const payee = scanned ?? (looked.state === "found" ? (looked.address as Hex) : undefined);
  const payeeHandle = scanned ? "" : (looked.handle ?? "");
  const self = !!payee && !!signer && payee.toLowerCase() === signer.address.toLowerCase();
  // Online only: offline there is nothing to ask, and the payee's phone checks
  // its own limit when it receives the note.
  const blocked = useRecipientBlocked(self ? null : payee, amt);
  const canSign =
    cfg.deployed && !!signer && optedIn && !!payee && !self && amt > 0n && amt <= total && tranche !== null && state !== "signing" && !blocked;

  const onScan = useCallback((text: string) => {
    setTo(parsePayInput(text).to);
    setScanning(false);
  }, []);

  // What was typed or scanned names the payee of the note about to be shown.
  const [noteHandle, setNoteHandle] = useState("");

  async function sign() {
    if (!signer || !payee || tranche === null) return;
    setState("signing");
    try {
      const auth = buildAuthorization({ from: signer.address, to: payee, id: tranche, amount: amt });
      const n =
        signer.kind === "passkey"
          ? await signPasskeyNote({
              chainId: cfg.chainId,
              relay: cfg.relay,
              auth,
              signer: passkeySigner(signer.credential),
              publicKey: signer.publicKey,
              ownerIndex: signer.ownerIndex,
              initOwners: signer.initOwners,
            })
          : await signEoaNote({ chainId: cfg.chainId, relay: cfg.relay, auth, account: getEmbeddedAccount() });
      const link = noteToLink(n, window.location.origin);
      await putOutbox({
        key: noteKey(n),
        note: link.slice(link.indexOf("#") + 1),
        from: auth.from,
        to: payee,
        toHandle: payeeHandle || undefined,
        id: tranche.toString(),
        amount: amt.toString(),
        validBefore: Number(auth.validBefore),
        status: "pending",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      setNoteHandle(payeeHandle);
      setNote(n);
      setState("idle");
    } catch {
      setState("error");
    }
  }

  if (note) {
    const link = noteToLink(note, window.location.origin);
    return (
      <section data-testid="courier-note-ready" className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card">
        <p className="text-lg font-bold text-foreground">{t("noteReadyTitle")}</p>
        <p className="text-2xl font-extrabold text-foreground" dir="ltr">
          {formatIou(note.auth.amount)}
        </p>
        <p className="text-xs text-muted">
          {t("to")} {noteHandle && <bdi dir="ltr" className="font-bold text-foreground">@{noteHandle} </bdi>}
          {tv("checkCode")} <CheckCode address={note.auth.to} testid="courier-note-code" className="text-sm" />
        </p>
        <QrCode value={link} size={288} />
        <p className="text-sm text-foreground">{t("noteReadyBody")}</p>
        <p className="text-xs text-muted">
          {t("checkExpiry")} {fmt(Number(note.auth.validBefore))}
        </p>
        <div className="flex w-full gap-sm">
          {typeof navigator !== "undefined" && "share" in navigator && (
            <button
              type="button"
              onClick={() => navigator.share({ url: link }).catch(() => {})}
              className="flex-1 rounded-pill bg-primary py-sm text-sm font-bold text-primary-foreground"
            >
              {t("shareLink")}
            </button>
          )}
          <button
            type="button"
            onClick={() => navigator.clipboard?.writeText(link).then(() => setCopied(true))}
            className="flex-1 rounded-pill border border-primary py-sm text-sm font-medium text-primary"
          >
            {copied ? t("copied") : t("copyLink")}
          </button>
        </div>
        <p className="rounded-md bg-warning/10 p-md text-xs text-foreground">{t("payerWarning")}</p>
        <div className="flex w-full gap-sm">
          <button
            type="button"
            onClick={() => {
              setNote(null);
              setAmount("");
              setTo("");
              setCopied(false);
            }}
            className="flex-1 rounded-pill border border-border py-sm text-sm font-medium text-foreground"
          >
            {t("newNote")}
          </button>
          <Link href="/courier" className="flex-1 rounded-pill border border-border py-sm text-sm font-medium text-foreground">
            {t("title")}
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-lg rounded-lg bg-surface p-xl shadow-card">
      {/* Signing a note gives money away like a payment does: same confirmation
          (check code, first-time and look-alike warnings). */}
      {confirming && signer && payee && (
        <V1hConfirmPayment
          me={signer.address}
          recipient={{ account: payee, handle: payeeHandle || null, sarraf: scanned ? null : looked.sarraf }}
          amount={amt}
          memo=""
          offline={!online}
          onCancel={() => setConfirming(false)}
          onConfirm={(paid) => {
            setConfirming(false);
            rememberPaid(signer.address, paid);
            void sign();
          }}
        />
      )}
      <div className="flex items-center justify-between gap-md">
        <h1 className="text-xl font-medium text-foreground">{t("payOffline")}</h1>
        <OnlineBadge online={online} />
      </div>
      {!cfg.deployed && <p className="text-sm text-muted">{t("notDeployed")}</p>}
      {cfg.deployed && !signer && <p className="text-sm text-muted">{t("noWallet")}</p>}
      {cfg.deployed && signer && !optedIn && (
        <p className="rounded-md bg-warning/10 p-md text-sm text-foreground">
          {t("enableTitle")}: {online ? <Link href="/courier" className="text-primary underline">{t("enableButton")}</Link> : t("needOnlineToEnable")}
        </p>
      )}

      <div>
        <label htmlFor="courier-to" className="mb-xs block text-sm font-medium text-muted">
          {t("payeeLabel")}
        </label>
        <input
          id="courier-to"
          dir="ltr"
          value={to}
          onChange={(e) => {
            const v = e.target.value;
            if (/^https?:\/\/|^\/pay\?/i.test(v.trim())) onScan(v);
            else setTo(v);
          }}
          placeholder={t("payeePlaceholder")}
          className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none placeholder:text-muted focus:border-focus"
        />
        {!scanned && to.trim() && !online && <p className="mt-xs text-xs text-danger">{t("handleNeedsOnline")}</p>}
        {payee && !self && (
          <p className="mt-xs text-xs text-muted">
            ✓ {payeeHandle && <bdi dir="ltr" className="font-bold text-foreground">@{payeeHandle} </bdi>}
            {tv("checkCode")} <CheckCode address={payee} testid="courier-payee-code" className="text-sm" />
          </p>
        )}
        {!scanned && online && (looked.state === "invalid" || looked.state === "notFound") && (
          <p className="mt-xs text-xs text-danger">{t("badPayee")}</p>
        )}
      </div>
      {scanning ? (
        <V1cScanner onResult={onScan} onClose={() => setScanning(false)} />
      ) : (
        <button type="button" onClick={() => setScanning(true)} className="rounded-pill border border-primary py-sm text-sm font-medium text-primary">
          {t("scanPayee")}
        </button>
      )}

      <AmountField value={amount} onChange={setAmount} id="courier-amount" />
      <div className="rounded-md bg-surface-alt p-md">
        {snapshot ? (
          <>
            <p className="text-sm font-medium text-foreground">
              {t("available", { amount: formatIou(total) })}
            </p>
            <p className="mt-xs text-xs text-muted">{t("availableHint", { when: fmt(Math.floor(snapshot.at / 1000)) })}</p>
          </>
        ) : (
          <p className="text-xs text-muted">{t("neverSynced")}</p>
        )}
      </div>
      {amt > total && <p className="text-xs text-danger">{t("overAvailable")}</p>}
      {amt > 0n && amt <= total && tranche === null && <p className="text-xs text-danger">{t("noTranche")}</p>}
      <p className="text-xs text-muted">{t("validFor")}</p>
      {state === "error" && <p className="text-sm text-danger">{t("signFailed")}</p>}
      {blocked && <RecipientBlockedNote />}
      <button
        type="button"
        data-testid="courier-sign"
        onClick={() => setConfirming(true)}
        disabled={!canSign}
        className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
      >
        {state === "signing" ? t("signing") : t("signButton")}
      </button>
    </section>
  );
}
