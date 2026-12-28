"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatIou, type Hex } from "@dovizir/sdk";
import { CheckCode } from "@/components/check-code";
import type { InboxItem, InboxStatus, OutboxStatus } from "@/lib/courier/store";
import type { Allowance, PayeeProfile, Refusal } from "@/lib/courier/limits";

/** The other side of a note: the @handle if this phone knows it, and their check code. */
function Party({ account, handle }: { account: string; handle?: string }) {
  const t = useTranslations("v1h");
  return (
    <>
      {handle && <bdi dir="ltr" className="font-bold">@{handle} </bdi>}
      {t("checkCode")} <CheckCode address={account} testid="courier-party" className="text-xs" />
    </>
  );
}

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
  words: "bg-danger/10 text-danger",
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
  handle,
  validBefore,
  status,
  outgoing,
  action,
  unverifiedPayer,
}: {
  amount: string;
  counterparty: Hex;
  handle?: string;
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
          {outgoing ? t("to") : t("from")} <Party account={counterparty} handle={handle} />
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

// ------------------------------------------------- offline exposure limits

/** An amount for an ICU argument: bidi-isolated so it stays LTR in an RTL sentence. */
export const usdt = (v: bigint) => `⁦${formatIou(v)} USDT⁩`;

export function useRelativeExpiry() {
  const locale = useLocale();
  return (validBefore: number, nowS: number) => {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    const d = validBefore - nowS;
    if (Math.abs(d) >= 86_400) return rtf.format(Math.round(d / 86_400), "day");
    if (Math.abs(d) >= 3_600) return rtf.format(Math.round(d / 3_600), "hour");
    return rtf.format(Math.max(1, Math.round(d / 60)), "minute");
  };
}

/** The payee's remaining offline allowance (receive screen and hub). */
export function OfflineAllowanceCard({ allowance, profile }: { allowance: Allowance; profile: PayeeProfile | null }) {
  const t = useTranslations("v11courier.limits");
  const { limits, exposure, remaining, nextNoteMax, headroom } = allowance;
  const usedPct = limits.total > 0n ? Number((exposure.total * 100n) / limits.total) : 100;
  const full = nextNoteMax === 0n;
  return (
    <section data-testid="courier-allowance" className="flex flex-col gap-sm rounded-lg bg-surface p-xl shadow-card">
      <p className="text-sm font-medium text-muted">{t("allowanceTitle")}</p>
      <p data-testid="courier-allowance-left" className={`text-lg font-bold ${full ? "text-danger" : "text-foreground"}`}>
        {full ? t("allowanceFull") : t("allowanceLeft", { amount: usdt(remaining) })}
      </p>
      <div
        className="h-2 w-full overflow-hidden rounded-pill bg-surface-alt"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, usedPct)}
      >
        <div
          className={`h-full ${full ? "bg-danger" : "bg-primary"}`}
          style={{ width: `${Math.min(100, Math.max(usedPct, exposure.total > 0n ? 3 : 0))}%` }}
        />
      </div>
      <p className="text-xs text-muted">{t("allowanceUsed", { used: usdt(exposure.total), total: usdt(limits.total) })}</p>
      <ul className="flex flex-col gap-xs text-sm text-foreground">
        {!full && <li>{t("allowanceNextNote", { amount: usdt(nextNoteMax) })}</li>}
        <li>{t("allowancePerPayer", { amount: usdt(limits.perPayer) })}</li>
        {headroom !== undefined && headroom < limits.total - exposure.total && (
          <li>{t(allowance.wordsBound ? "allowanceWordsRoom" : "allowanceWalletRoom", { amount: usdt(headroom) })}</li>
        )}
        <li className="text-xs text-muted">{t("allowanceLevel", { level: t(`level${limits.tier}`) })}</li>
      </ul>
      {!profile && <p className="text-xs text-muted">{t("allowanceDefault")}</p>}
      <p className="text-xs text-muted">{t("allowanceWhy")}</p>
    </section>
  );
}

/** Why a note was refused: it is never saved and never counted. */
export function RefusalCard({ refusal }: { refusal: Refusal }) {
  const t = useTranslations("v11courier.limits");
  const body = (() => {
    switch (refusal.reason) {
      case "perNote":
      case "perNoteUnproven":
        return t(`refused.${refusal.reason}`, { limit: usdt(refusal.limit) });
      case "perPayer":
      case "total":
      case "walletCap":
      case "words":
        return t(`refused.${refusal.reason}`, { left: usdt(refusal.left) });
      case "stale":
        return t("refused.stale", { hours: Math.round(refusal.maxAgeS / 3600) });
      case "expiresSoon":
        return refusal.minRemainingS >= 3600
          ? t("refused.expiresSoonOffline", { hours: Math.round(refusal.minRemainingS / 3600) })
          : t("refused.expiresSoonOnline", { minutes: Math.round(refusal.minRemainingS / 60) });
      default:
        return t(`refused.${refusal.reason}`);
    }
  })();
  return (
    <div
      data-testid="courier-refused"
      data-reason={refusal.reason}
      role="alert"
      className="rounded-md border border-danger bg-danger/10 p-md text-sm text-foreground"
    >
      <p className="font-bold text-danger">✗ {t("refusedTitle")}</p>
      <p className="mt-xs">{body}</p>
      <p className="mt-xs text-xs text-muted">{t("refusedNotSaved")}</p>
    </div>
  );
}

/** Received notes that have not settled: amount, payer, state and time to expiry. */
export function UnsettledNotes({ items, nowS }: { items: InboxItem[]; nowS: number }) {
  const t = useTranslations("v11courier");
  const rel = useRelativeExpiry();
  const total = items.reduce((s, i) => s + BigInt(i.amount), 0n);
  return (
    <section data-testid="courier-unsettled">
      <div className="mb-md flex flex-wrap items-baseline justify-between gap-x-md">
        <h2 className="text-lg font-medium text-foreground">{t("limits.unsettledTitle")}</h2>
        {items.length > 0 && <span className="text-sm text-muted">{t("limits.unsettledSummary", { amount: usdt(total) })}</span>}
      </div>
      {items.length === 0 ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("limits.unsettledEmpty")}</p>
      ) : (
        <ul className="divide-y divide-border rounded-md bg-surface shadow-sm">
          {items.map((i) => (
            <li key={i.key} data-testid="courier-unsettled-row" data-status={i.status} className="flex flex-col gap-xs p-lg">
              <div className="flex items-center justify-between gap-md">
                <span className="text-xs text-muted">
                  {t("from")} <Party account={i.from} />
                </span>
                <span dir="ltr" className="text-sm font-bold text-foreground">
                  {formatIou(BigInt(i.amount))}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-sm">
                <StatusPill status={i.status} />
                {i.payerProven === false && (
                  <span className="rounded-pill bg-warning/15 px-md py-xs text-xs font-medium text-foreground">⚠ {t("payerUnverified")}</span>
                )}
                <span className={`text-xs ${i.validBefore - nowS < 86_400 ? "font-bold text-danger" : "text-muted"}`}>
                  {t("limits.expiresIn", { when: rel(i.validBefore, nowS) })}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
