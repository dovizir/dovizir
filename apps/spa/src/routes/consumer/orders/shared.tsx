"use client";

import { sarrafSlug } from "@dovizir/sdk";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { indexer } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { formatLocaleNumber, ramp, type OrderRecord, type FirmQuoteRecord } from "@/lib/ramp";
import { Countdown } from "@/components/toman/ui";
import { SarrafAvatar } from "@/components/sarraf-avatar";
import {
  ageParts,
  isUnauthorized,
  orderExpired,
  type RfqEntry,
  type TimelineStep,
} from "@/lib/order-timeline";

/** A row on /orders: a real order, or an RFQ that has not become one yet. */
export type Entry =
  | { kind: "order"; id: string; createdAt: number; order: OrderRecord }
  | {
      kind: "rfq";
      id: string;
      createdAt: number;
      rfq: RfqEntry & { sarraf: string; fiat: string; usdtAmount?: string; fiatAmount?: string };
      quote?: FirmQuoteRecord;
    };

/** RFQs older than this that never became an order are not listed. */
const RFQ_WINDOW_S = 24 * 3600;

/**
 * Session-authenticated reads that survive a 401: lib/ramp.ts drops the dead
 * token on a 401, so one retry signs in again and repeats the read.
 */
export function useSessionRead() {
  const session = useRampSession();
  return async <T,>(read: () => Promise<T>): Promise<T> => {
    try {
      return await session.wrap(read);
    } catch (e) {
      if (isUnauthorized(e)) return session.wrap(read);
      throw e;
    }
  };
}

/** Every ramp order and open RFQ of `customer`, newest first. */
export async function loadEntries(customer: string, nowSec: number): Promise<Entry[]> {
  const [{ orders }, { rfqs }] = await Promise.all([
    ramp.listOrders({ customer }),
    ramp.listRfqs({ customer }),
  ]);
  const taken = new Set(orders.map((o) => o.quoteId));
  const open = rfqs.filter((r) => !(r.quoteId && taken.has(r.quoteId)) && nowSec - r.createdAt < RFQ_WINDOW_S);
  const rfqEntries = await Promise.all(
    open.slice(0, 10).map(async (r): Promise<Entry> => {
      const quote = r.status === "quoted" ? (await ramp.getRfq(r.id).catch(() => null))?.quote : undefined;
      return {
        kind: "rfq",
        id: r.id,
        createdAt: r.createdAt,
        rfq: {
          id: r.id,
          direction: r.direction,
          status: r.status,
          createdAt: r.createdAt,
          validUntil: quote?.validUntil,
          quoteCreatedAt: quote?.createdAt,
          sarraf: r.sarraf,
          fiat: r.fiat,
          usdtAmount: r.usdtAmount,
          fiatAmount: r.fiatAmount,
        },
        quote,
      };
    }),
  );
  const entries: Entry[] = [
    ...orders.map((o): Entry => ({ kind: "order", id: o.id, createdAt: o.createdAt, order: o })),
    ...rfqEntries,
  ];
  return entries.sort((a, b) => b.createdAt - a.createdAt);
}

export function useNowSec(everyMs = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

/** The desk's certified name and logo, else its slug. */
export function DeskTag({ sarraf }: { sarraf: string }) {
  const profile = useQuery({
    queryKey: ["sarraf-profile", sarraf],
    queryFn: () => indexer.sarrafProfile(sarraf),
    enabled: !!sarraf,
    staleTime: 5 * 60_000,
    retry: 0,
  }).data?.profile;
  return (
    <span className="flex min-w-0 items-center gap-xs">
      {profile?.name && <SarrafAvatar name={profile.name} logo={profile.logo} size="sm" />}
      {profile?.name ? (
        <span className="truncate font-medium text-foreground">{profile.name}</span>
      ) : (
        <span dir="ltr" className="font-mono">
          {sarrafSlug(sarraf)}
        </span>
      )}
    </span>
  );
}

export function Age({ at, now }: { at: number; now: number }) {
  const t = useTranslations("v1orders");
  const locale = useLocale();
  const { unit, n } = ageParts(at, now);
  return <span>{t(`age_${unit}`, { n: formatLocaleNumber(n, locale) })}</span>;
}

/** The time left to pay at the accepted price, or that it is over. */
export function PayBy({ order, now }: { order: OrderRecord; now: number }) {
  const t = useTranslations("v1orders");
  const tp = useTranslations("market");
  if (order.status !== "QUOTED" || !order.payBy) return null;
  return (
    <p data-testid="order-pay-by" className="text-xs text-muted">
      {orderExpired(order, now) ? t("status_rfqExpired") : <>{tp("payWithin")} <Countdown until={order.payBy} /></>}
    </p>
  );
}

export function useFormatTime() {
  const locale = useLocale();
  return (sec: number) => {
    try {
      return new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(sec * 1000);
    } catch {
      return new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ");
    }
  };
}

const DOT: Record<TimelineStep["state"], string> = {
  done: "bg-success border-success",
  current: "bg-primary border-primary ring-4 ring-primary/20",
  upcoming: "bg-surface border-border",
  failed: "bg-danger border-danger",
};

/** Vertical status timeline: one row per step, with its time and its actor. */
export function Timeline({ steps }: { steps: TimelineStep[] }) {
  const t = useTranslations("v1orders");
  const fmt = useFormatTime();
  return (
    <ol data-testid="order-timeline" className="flex flex-col">
      {steps.map((s, i) => (
        <li key={s.key} data-state={s.state} className="relative flex gap-md pb-lg last:pb-0">
          {i < steps.length - 1 && (
            <span
              aria-hidden
              className={`absolute start-[7px] top-[18px] h-[calc(100%-14px)] w-[2px] ${
                s.state === "done" ? "bg-success/50" : "bg-border"
              }`}
            />
          )}
          <span aria-hidden className={`mt-[3px] h-4 w-4 shrink-0 rounded-full border-2 ${DOT[s.state]}`} />
          <div className="min-w-0 flex-1">
            <p
              className={`text-sm ${
                s.state === "upcoming" ? "text-muted" : s.state === "failed" ? "font-medium text-danger" : "font-medium text-foreground"
              }`}
            >
              {t(`step_${s.key}`)}
            </p>
            <p className="text-xs text-muted">
              {s.actor !== "none" && t(s.actor === "you" ? "byYou" : "byDesk")}
              {s.actor !== "none" && (s.at || s.state === "current") ? " · " : ""}
              {s.at ? fmt(s.at) : s.state === "current" ? t("inProgress") : ""}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Pill for an order status or RFQ state. */
export function StatusPill({ label, tone }: { label: string; tone: "open" | "you" | "done" | "failed" }) {
  const cls =
    tone === "done"
      ? "bg-success/10 text-success"
      : tone === "failed"
        ? "bg-danger/10 text-danger"
        : tone === "you"
          ? "bg-primary text-primary-foreground"
          : "bg-surface-alt text-foreground";
  return <span className={`shrink-0 rounded-pill px-md py-[2px] text-xs font-medium ${cls}`}>{label}</span>;
}
