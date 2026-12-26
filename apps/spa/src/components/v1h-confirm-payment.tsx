"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { FullScreen } from "@/components/v1h-full-screen";
import { CheckCode } from "@/components/check-code";
import { type Recipient } from "@/lib/directory";
import { checkRecipient, loadPaid, type Paid } from "@/lib/v1h/recipient";

/**
 * Every payment passes here, however the recipient was filled in (typed, link,
 * QR): @handle, the recipient's sarraf and the six-digit check code their own
 * Receive screen shows (computed here from the address about to be signed),
 * with warnings for a first payment and for look-alikes
 * of people already paid. No address: the handle is who they are.
 */
export function V1hConfirmPayment({ me, recipient, amount, memo, offline, onCancel, onConfirm }: {
  me: string;
  recipient: Recipient;
  amount: bigint;
  memo: string;
  /** Offline note (v1.1 courier): the sarraf cannot be checked; the check code still can. */
  offline?: boolean;
  onCancel: () => void;
  onConfirm: (to: Paid) => void;
}) {
  const t = useTranslations("v1h");
  const tCommon = useTranslations("common");
  const [paid] = useState(() => loadPaid(me));

  const handle = recipient.handle ?? "";
  const check = checkRecipient({ address: recipient.account, handle }, paid);
  const warn = check.lookalike ?? check.handleMoved;

  return (
    <FullScreen testid="confirm-payment" labelledBy="confirm-pay-title" onCancel={onCancel}>
      <h1 id="confirm-pay-title" className="font-heading text-2xl font-extrabold text-primary">{t("payCheckTitle")}</h1>
      <p dir="ltr" className="text-center text-3xl font-bold text-foreground">{formatIou(amount)} USDT</p>

      {warn && (
        <div role="alert" data-testid="lookalike-warning" className="rounded-lg border-2 border-danger bg-danger/10 p-lg">
          <p className="text-base font-bold text-danger">{check.handleMoved ? t("movedTitle") : t("lookalikeTitle")}</p>
          <p className="mt-xs text-sm text-foreground">{check.handleMoved ? t("movedBody") : t("lookalikeBody")}</p>
          <p className="mt-xs text-sm font-bold text-foreground">
            {warn.handle ? <bdi dir="ltr" className="font-mono">@{warn.handle}</bdi> : t("noHandle")}
          </p>
        </div>
      )}
      {check.firstTime && (
        <p data-testid="first-time" className="rounded-md bg-surface-alt p-md text-sm font-semibold text-foreground">{t("firstTime")}</p>
      )}

      <dl className="flex flex-col gap-md rounded-lg border border-border bg-surface p-lg">
        {/* Offline, a scanned code names no @handle: say nothing rather than "no handle". */}
        <div hidden={offline && !handle}>
          <dt className="text-xs text-muted">{t("payHandle")}</dt>
          <dd data-testid="confirm-handle" className="text-base font-bold text-foreground">
            {handle ? <span dir="ltr">@{handle}</span> : t("noHandle")}
          </dd>
        </div>
        <div hidden={offline && !recipient.sarraf}>
          <dt className="text-xs text-muted">{t("paySarraf")}</dt>
          <dd data-testid="confirm-sarraf" className="text-sm text-foreground">
            {recipient.sarraf ? (
              <bdi className="font-bold">{recipient.sarraf.name ?? recipient.sarraf.slug}</bdi>
            ) : t("noSarraf")}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("checkCode")}</dt>
          <dd>
            <CheckCode address={recipient.account} testid="confirm-code" />
          </dd>
          <dd className="mt-xs text-xs text-muted">{t("checkCodeHint")}</dd>
        </div>
        {memo && (
          <div>
            <dt className="text-xs text-muted">{t("payMemo")}</dt>
            <dd dir="auto" className="break-words text-sm text-foreground">{memo}</dd>
          </div>
        )}
      </dl>
      {offline && (
        <p data-testid="confirm-offline" className="rounded-md bg-warning/10 p-md text-sm text-foreground">{t("payOffline")}</p>
      )}

      <div className="mt-auto flex flex-col gap-sm">
        <button
          type="button"
          onClick={() => onConfirm({ address: recipient.account, handle })}
          className={`rounded-pill py-md text-sm font-bold disabled:opacity-50 ${warn ? "border border-danger text-danger" : "bg-primary text-primary-foreground"}`}
        >
          {warn ? t("payAnyway") : t("payConfirm")}
        </button>
        <button type="button" data-safe onClick={onCancel} className="rounded-pill border border-primary py-md text-sm font-bold text-primary">
          {tCommon("cancel")}
        </button>
      </div>
    </FullScreen>
  );
}
