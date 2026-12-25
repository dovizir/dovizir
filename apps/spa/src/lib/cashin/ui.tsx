/** Pieces the shop, customer and desk cash-in screens share. */
import { useLocale, useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { UnitMark } from "@/components/unit-mark";
import { formatLocaleNumber } from "@/lib/ramp";
import { CashInError, type CashInOrder, type CashInStatus } from "./api";

const ERROR_CODES = [
  "session", "per-sale", "too-small", "shop-day", "customer-day", "customer-month", "customer-busy",
  "not-enabled", "suspended", "not-your-member", "not-shop-tier", "not-certified", "customer-not-member",
  "self", "no-rate", "state", "not-found", "chain-unavailable", "over-max", "slow-down",
];

/** The translated reason for a failed call; a declined passkey reads as "cancelled". */
export function useCashInErrorText() {
  const t = useTranslations("cashin.error");
  return (e: unknown) => {
    if (e instanceof CashInError) return t(ERROR_CODES.includes(e.code) ? e.code : "generic");
    return t("generic");
  };
}

export const usdt = (amount: string) => formatIou(BigInt(amount));

export function Rial({ value }: { value: string }) {
  const t = useTranslations("cashin");
  const locale = useLocale();
  return <span>{t("rial", { amount: formatLocaleNumber(Number(value), locale) })}</span>;
}

export function Usdt({ value }: { value: string }) {
  return (
    <span dir="ltr" className="inline-flex items-baseline gap-xs">
      {usdt(value)} <UnitMark />
    </span>
  );
}

const TONE: Record<CashInStatus, string> = {
  PENDING: "bg-surface-alt text-muted",
  CONFIRMED: "bg-surface-alt text-foreground",
  CASH_RECEIVED: "bg-primary/10 text-primary",
  COMPLETED: "bg-success/10 text-success",
  CANCELLED: "bg-surface-alt text-muted",
  EXPIRED: "bg-surface-alt text-muted",
  DISPUTED: "bg-danger/10 text-danger",
};

export function StatusChip({ status }: { status: CashInStatus }) {
  const t = useTranslations("cashin.status");
  return <span className={`shrink-0 rounded-pill px-sm py-xs text-xs font-medium ${TONE[status]}`}>{t(status)}</span>;
}

/** What is exchanged: rial cash, hawala, the rate and the shop's commission. */
export function Amounts({ o, shop = false }: { o: CashInOrder; shop?: boolean }) {
  const t = useTranslations("cashin");
  const locale = useLocale();
  const row = "flex flex-wrap items-baseline justify-between gap-x-md gap-y-xs py-xs";
  return (
    <dl className="text-sm" data-testid="cashin-amounts">
      <div className={row}>
        <dt className="text-muted">{t(shop ? "cashToTake" : "cashToPay")}</dt>
        <dd className="text-lg font-bold text-foreground" data-testid="cashin-rial">
          <Rial value={o.fiatAmount} />
        </dd>
      </div>
      <div className={row}>
        <dt className="text-muted">{t(shop ? "hawalaToSend" : "hawalaAmount")}</dt>
        <dd className="text-lg font-bold text-foreground">
          <Usdt value={o.amount} />
        </dd>
      </div>
      <div className={row}>
        <dt className="text-muted">{t("sellRate")}</dt>
        <dd className="text-foreground">
          <Rial value={o.sellRate} />
        </dd>
      </div>
      <div className={row}>
        <dt className="text-muted">{t("commission")}</dt>
        <dd className="text-foreground">
          {t("percent", { value: (o.commissionBps / 100).toLocaleString(locale) })}
        </dd>
      </div>
    </dl>
  );
}
