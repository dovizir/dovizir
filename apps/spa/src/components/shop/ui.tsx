"use client";

import { Link } from "react-router-dom";
import { useLocale, useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { UnitMark } from "@/components/unit-mark";
import { shopErrorKey, type ShopOrderRow } from "@/lib/shop/api";
import type { TxState } from "@/lib/v1d/use-v1d";

export function Amount({ value }: { value: string | bigint }) {
  return (
    <span className="whitespace-nowrap">
      <bdi dir="ltr">{formatIou(BigInt(value))}</bdi> <UnitMark />
    </span>
  );
}

export function useWhen() {
  const locale = useLocale();
  return (at: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(at * 1000));
}

export function Handle({ handle }: { handle: string | null }) {
  const t = useTranslations("shopping");
  return handle ? <bdi dir="ltr">@{handle}</bdi> : <>{t("noHandle")}</>;
}

export function ShopTxStatus({ state }: { state: TxState }) {
  const t = useTranslations("shopping");
  const tx = useTranslations("v1d");
  if (state.status === "idle") return null;
  return (
    <p
      role="status"
      data-testid="shop-tx"
      data-status={state.status}
      className={`text-sm ${state.status === "done" ? "text-success" : state.status === "error" ? "text-danger" : "text-muted"}`}
    >
      {state.status === "pending" ? (state.late ? tx("txLate") : t("working")) : state.status === "done" ? t("done") : state.plain ? state.error : t(shopErrorKey(state.error))}
    </p>
  );
}

export function OrderList({ orders, base, empty }: { orders: ShopOrderRow[]; base: string; empty: string }) {
  const t = useTranslations("shopping");
  if (!orders.length) return <p className="rounded-md bg-surface-alt p-md text-sm text-muted">{empty}</p>;
  return (
    <ul className="divide-y divide-border">
      {orders.map((o) => (
        <li key={o.id}>
          <Link to={`${base}/${o.id}`} data-testid={`shop-order-${o.id}`} className="flex flex-wrap items-center justify-between gap-sm py-md">
            <span className="text-sm text-foreground">
              <bdi>{t("orderNo", { id: o.id })}</bdi> · <Handle handle={o.role === "shop" ? o.buyerHandle : o.shopHandle} />
            </span>
            <span className="text-sm font-semibold text-foreground">
              <Amount value={o.amount} />
            </span>
            <span className="w-full text-xs text-muted">{t(`status.${o.status}`)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
