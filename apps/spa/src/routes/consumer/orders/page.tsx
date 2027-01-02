"use client";

import { FiatAmount } from "@/components/fiat-amount";
import { fiatUnit } from "@/lib/fiat-amount";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { formatIou } from "@dovizir/sdk";
import { isFinal, orderNext, rfqNext } from "@/lib/order-timeline";
import { Age, DeskTag, loadEntries, StatusPill, useNowSec, useSessionRead, type Entry } from "./shared";

/** "My orders": every remote cash-in/out of the customer, newest first. */
export default function OrdersPage() {
  const t = useTranslations("v1orders");
  const unit = useTranslations("common")("unit");
  const { address } = useAccount();
  const read = useSessionRead();
  const now = useNowSec(30_000);

  const q = useQuery({
    queryKey: ["ramp", "my-orders", address?.toLowerCase()],
    enabled: !!address,
    queryFn: () => read(() => loadEntries(address!, Math.floor(Date.now() / 1000))),
    // Poll while anything is still moving; stop once every order is final.
    refetchInterval: (query) => {
      const data = query.state.data as Entry[] | undefined;
      if (!data) return false;
      return data.some((e) => e.kind === "rfq" || !isFinal(e.order.status)) ? 5000 : false;
    },
    retry: 1,
  });

  return (
    <div className="flex flex-col gap-xl">
      <header>
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <p className="mt-xs text-sm text-muted">{t("subtitle")}</p>
      </header>

      {!address ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("connectFirst")}</p>
      ) : q.isLoading ? (
        <ul data-testid="orders-loading" className="flex flex-col gap-md" aria-busy>
          {[0, 1, 2].map((i) => (
            <li key={i} className="h-[76px] animate-pulse rounded-lg bg-surface shadow-card" />
          ))}
        </ul>
      ) : q.isError ? (
        <div data-testid="orders-error" className="rounded-md bg-danger/10 p-lg text-sm text-danger">
          <p>{t("loadError")}</p>
          <button type="button" onClick={() => q.refetch()} className="mt-sm font-medium underline">
            {t("retry")}
          </button>
        </div>
      ) : !q.data?.length ? (
        <div data-testid="orders-empty" className="rounded-lg bg-surface p-xl text-center shadow-card">
          <p className="text-sm text-muted">{t("empty")}</p>
          <div className="mt-lg grid grid-cols-2 gap-sm">
            <Link href="/cash-in" className="rounded-pill bg-primary py-sm text-sm font-bold text-primary-foreground">
              {t("startCashIn")}
            </Link>
            <Link href="/cash-out" className="rounded-pill bg-surface-alt py-sm text-sm font-bold text-foreground">
              {t("startCashOut")}
            </Link>
          </div>
        </div>
      ) : (
        <ul data-testid="orders-list" className="flex flex-col gap-md">
          {q.data.map((e) => (
            <li key={`${e.kind}-${e.id}`}>
              <Row e={e} now={now} unit={unit} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Row({ e, now, unit }: { e: Entry; now: number; unit: string }) {
  const t = useTranslations("v1orders");
  const locale = useLocale();
  const direction = e.kind === "order" ? e.order.direction : e.rfq.direction;
  const sarraf = e.kind === "order" ? e.order.sarraf : e.rfq.sarraf;
  const fiat = e.kind === "order" ? e.order.fiat : e.rfq.fiat;
  const usdt = e.kind === "order" ? e.order.usdtAmount : (e.quote?.usdtAmount ?? e.rfq.usdtAmount);
  const fiatAmount = e.kind === "order" ? e.order.fiatAmount : (e.quote?.fiatAmount ?? e.rfq.fiatAmount);
  const next = e.kind === "order" ? orderNext(e.order, now) : rfqNext(e.rfq, now);
  const label =
    next.hint === "quoteExpired"
      ? t("status_rfqExpired")
      : e.kind === "order"
        ? t(`status_${e.order.status}`)
        : t(e.rfq.status === "quoted" ? "status_rfqQuoted" : "status_rfqPending");
  const tone =
    e.kind === "order" && e.order.status === "SETTLED"
      ? "done"
      : (e.kind === "order" && e.order.status === "REJECTED") || next.hint === "quoteExpired"
        ? "failed"
        : next.actor === "you"
          ? "you"
          : "open";
  const href = e.kind === "order" ? `/orders/${e.id}` : `/orders/rfq/${e.id}`;

  return (
    <Link
      href={href}
      data-testid="order-row"
      data-status={e.kind === "order" ? e.order.status : `rfq-${e.rfq.status}`}
      className="block rounded-lg bg-surface p-lg shadow-card"
    >
      <div className="flex items-center justify-between gap-sm">
        <span className="text-sm font-semibold text-foreground">
          {t(direction === "on-ramp" ? "dirIn" : "dirOut")}
        </span>
        <StatusPill label={label} tone={tone} />
      </div>
      <div className="mt-xs flex items-center justify-between gap-sm text-sm">
        <span dir="ltr" className="font-bold text-foreground">
          {usdt ? `${formatIou(BigInt(usdt))} ${unit}` : "—"}
        </span>
        <span className="text-muted">
          {fiatAmount ? <FiatAmount value={fiatAmount} fiat={fiat} /> : fiatUnit(fiat, locale)}
        </span>
      </div>
      <div className="mt-xs flex items-center justify-between gap-sm text-xs text-muted">
        <DeskTag sarraf={sarraf} />
        <Age at={e.createdAt} now={now} />
      </div>
      {next.actor === "you" && (
        <p className="mt-sm text-xs font-medium text-primary">{t(`hint_${next.hint}`)}</p>
      )}
    </Link>
  );
}
