"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatIou, type Hex } from "@dovizir/sdk";
import type { InboxStatus, OutboxStatus } from "@/lib/courier/store";

export const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

export function useFormatDate() {
  const locale = useLocale();
  return (unixSec: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(unixSec * 1000));
}

export function OnlineBadge({ online }: { online: boolean }) {
  const t = useTranslations("v11courier");
  return (
    <span
      data-testid="courier-online"
      className={`inline-flex items-center gap-xs rounded-pill px-md py-xs text-xs font-medium ${online ? "bg-success/10 text-success" : "bg-warning/15 text-foreground"}`}
    >
      <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${online ? "bg-success" : "bg-warning"}`} />
      {online ? t("online") : t("offline")}
    </span>
  );
}

/** The one thing a payee must understand: unsettled = not paid yet. */
export function PromiseBanner() {
  const t = useTranslations("v11courier");
  return (
    <section role="note" data-testid="courier-promise" className="rounded-lg border border-warning bg-warning/10 p-lg">
      <p className="text-sm font-bold text-foreground">⚠ {t("promiseTitle")}</p>
      <p className="mt-xs text-sm text-foreground">{t("promiseBody")}</p>
    </section>
  );
}

const TONE: Record<InboxStatus | OutboxStatus, string> = {
  pending: "bg-warning/15 text-foreground",
  relaying: "bg-primary/10 text-primary",
  settled: "bg-success/10 text-success",
  doubleSpend: "bg-danger/10 text-danger",
  cap: "bg-danger/10 text-danger",
  notOptedIn: "bg-danger/10 text-danger",
  error: "bg-warning/15 text-foreground",
  expired: "bg-danger/10 text-danger",
  canceled: "bg-danger/10 text-danger",
  invalid: "bg-danger/10 text-danger",
};

export function StatusPill({ status, outgoing }: { status: InboxStatus | OutboxStatus; outgoing?: boolean }) {
  const t = useTranslations("v11courier");
  return (
    <span data-testid="courier-status" className={`inline-block rounded-md px-md py-xs text-xs font-medium ${TONE[status]}`}>
      {outgoing ? t(`outStatus.${status}`) : t(`status.${status}`)}
    </span>
  );
}

export function NoteRow({
  amount,
  counterparty,
  validBefore,
  status,
  outgoing,
  action,
  unverifiedPayer,
}: {
  amount: string;
  counterparty: Hex;
  validBefore: number;
  status: InboxStatus | OutboxStatus;
  outgoing?: boolean;
  action?: React.ReactNode;
  /** Incoming note whose signer could not be tied to the payer. */
  unverifiedPayer?: boolean;
}) {
  const t = useTranslations("v11courier");
  const fmt = useFormatDate();
  return (
    <li className="flex flex-col gap-xs p-lg">
      <div className="flex items-center justify-between gap-md">
        <span className="text-xs text-muted">
          {outgoing ? t("to") : t("from")} <span dir="ltr">{short(counterparty)}</span>
        </span>
        <span dir="ltr" className={`text-sm font-bold ${outgoing ? "text-foreground" : "text-success"}`}>
          {outgoing ? "−" : "+"}
          {formatIou(BigInt(amount))}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <StatusPill status={status} outgoing={outgoing} />
        {unverifiedPayer && status !== "settled" && (
          <span className="rounded-pill bg-warning/15 px-md py-xs text-xs font-medium text-foreground">⚠ {t("payerUnverified")}</span>
        )}
        <span className="text-xs text-muted">
          {t("checkExpiry")} {fmt(validBefore)}
        </span>
      </div>
      {action}
    </li>
  );
}
