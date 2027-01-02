"use client";

import { plainError } from "@/lib/embedded/sponsor-message";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { scrub } from "@/lib/directory";
import { FiatAmount } from "@/components/fiat-amount";
import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { formatIou } from "@dovizir/sdk";
import { useRampAuth } from "@/lib/ramp-auth";
import { useSend } from "@/lib/hooks";
import { PayMethodPicker } from "@/components/v1g1-ramp-bits";
import { fileToBase64, ramp, type OrderRecord, type PayMethod } from "@/lib/ramp";
import {
  isFinal,
  orderActions,
  orderNext,
  orderTimeline,
  rfqActions,
  rfqNext,
  rfqTimeline,
  type Actor,
  type NextHint,
} from "@/lib/order-timeline";
import { DeskTag, PayBy, StatusPill, Timeline, useNowSec, useSessionRead } from "./shared";

const BTN = "w-full rounded-pill py-md text-sm font-bold disabled:opacity-50";
const PRIMARY = `${BTN} bg-primary text-primary-foreground`;
const QUIET = `${BTN} bg-surface-alt text-foreground`;
const DANGER = `${BTN} border border-danger/40 text-danger`;

function Shell({ children, title }: { children: ReactNode; title: string }) {
  const t = useTranslations("v1orders");
  return (
    <div className="flex flex-col gap-xl">
      <header className="flex items-center justify-between gap-sm">
        <h1 className="text-xl font-medium text-foreground">{title}</h1>
        <Link href="/orders" className="tap-link text-sm text-primary underline">
          {t("allOrders")}
        </Link>
      </header>
      {children}
    </div>
  );
}

function Now({ actor, hint }: { actor: Actor; hint: NextHint }) {
  const t = useTranslations("v1orders");
  const tone = actor === "you" ? "border-primary/40 bg-primary/5" : "border-border bg-surface-alt";
  return (
    <div data-testid="order-now" data-actor={actor} className={`rounded-md border p-lg ${tone}`}>
      <p className="text-xs font-medium text-muted">
        {actor === "you" ? t("nowYou") : actor === "desk" ? t("nowDesk") : t("nowDone")}
      </p>
      <p className="mt-xs text-sm font-medium text-foreground">{t(`hint_${hint}`)}</p>
    </div>
  );
}

function Amounts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="flex flex-col gap-xs text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-center justify-between gap-sm">
          <dt className="text-muted">{k}</dt>
          <dd dir="ltr" className="font-bold text-foreground">
            {v}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function LoadState({ isLoading, error, retry }: { isLoading: boolean; error: unknown; retry: () => void }) {
  const t = useTranslations("v1orders");
  if (isLoading) return <div data-testid="order-loading" className="h-64 animate-pulse rounded-lg bg-surface shadow-card" />;
  if (error)
    return (
      <div data-testid="order-error" className="rounded-md bg-danger/10 p-lg text-sm text-danger">
        <p>{t("loadError")}</p>
        <button type="button" onClick={retry} className="mt-sm font-medium underline">
          {t("retry")}
        </button>
      </div>
    );
  return null;
}

/** /orders/:id — one order: where it is, who acts next, and what the customer can do. */
export function OrderDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const t = useTranslations("v1orders");
  const tG = useTranslations("v1g1");
  const unit = useTranslations("common")("unit");
  const { address } = useAccount();
  const read = useSessionRead();
  const sign = useRampAuth();
  const { sendForOrder } = useSend();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const now = useNowSec();

  const q = useQuery<{ order: OrderRecord }>({
    queryKey: ["ramp", "order", id],
    enabled: !!address && !!id,
    queryFn: () => read(() => ramp.getOrder(id)),
    refetchInterval: (query) => {
      const o = (query.state.data as { order: OrderRecord } | undefined)?.order;
      return o && isFinal(o.status) ? false : 2500;
    },
    retry: 1,
  });
  const o = q.data?.order;
  const blocked = useRecipientBlocked(o && o.direction === "off-ramp" ? (o.sarraf as `0x${string}`) : null, o ? BigInt(o.usdtAmount) : 0n);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await q.refetch();
      void qc.invalidateQueries({ queryKey: ["ramp", "my-orders"] });
    } catch (e) {
      setError(scrub(plainError(e)));
    } finally {
      setBusy(false);
    }
  }

  if (!address) return <Shell title={t("detailTitle")}><p className="rounded-md bg-surface p-lg text-sm text-muted">{t("connectFirst")}</p></Shell>;
  if (!o) return <Shell title={t("detailTitle")}><LoadState isLoading={q.isLoading} error={q.error} retry={() => q.refetch()} /></Shell>;

  const inbound = o.direction === "on-ramp";
  const actions = orderActions(o, now);
  const next = orderNext(o, now);
  const expired = next.hint === "quoteExpired";
  const usdt = `${formatIou(BigInt(o.usdtAmount))} ${unit}`;
  const fiat = <FiatAmount value={o.fiatAmount} fiat={o.fiat} />;
  const tone = o.status === "SETTLED" ? "done" : o.status === "REJECTED" || expired ? "failed" : next.actor === "you" ? "you" : "open";

  // No hash: the indexer finds the transfer itself.
  const report = () =>
    run(async () => {
      await ramp.reportIouSent(o.id, { as: address, auth: await sign.iouSent(o.id, "") });
    });
  const reject = (key: "confirmCancel" | "confirmReject") => {
    if (!window.confirm(t(key))) return;
    void run(async () => {
      await ramp.rejectOrder(o.id, address, await sign.reject(o.id));
    });
  };

  return (
    <Shell title={t(inbound ? "dirIn" : "dirOut")}>
      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
        <div className="flex items-center justify-between gap-sm text-xs text-muted">
          <DeskTag sarraf={o.sarraf} />
          <StatusPill label={t(expired ? "status_rfqExpired" : `status_${o.status}`)} tone={tone} />
        </div>
        <Amounts rows={inbound ? [[t("youPay"), fiat], [t("youReceive"), usdt]] : [[t("youSend"), usdt], [t("youReceive"), fiat]]} />
        {o.payMethod && (
          <p className="text-xs text-muted">
            {t("payMethod")}: {tG(`method_${o.payMethod}`)}
          </p>
        )}
        {inbound && !isFinal(o.status) && !expired && (
          <div className="rounded-md bg-surface-alt p-md">
            <p className="text-xs font-medium text-muted">{t("deskBank")}</p>
            <p dir={o.sarrafBank ? "ltr" : undefined} className={`mt-xs text-sm ${o.sarrafBank ? "text-foreground" : "text-muted"}`}>
              {o.sarrafBank ?? t("bankPending")}
            </p>
          </div>
        )}
        {!inbound && o.customerBank && (
          <div className="rounded-md bg-surface-alt p-md">
            <p className="text-xs font-medium text-muted">{t("yourBank")}</p>
            <p dir="ltr" className="mt-xs text-sm text-foreground">{o.customerBank}</p>
          </div>
        )}
      </section>

      <Now actor={next.actor} hint={next.hint} />
      <PayBy order={o} now={now} />

      {actions.length > 0 && (
        <section data-testid="order-actions" className="flex flex-col gap-sm">
          {actions.includes("uploadReceipt") && (
            <>
              <input
                ref={file}
                type="file"
                accept="image/*,application/pdf"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f)
                    void run(async () => {
                      const dataBase64 = await fileToBase64(f);
                      await ramp.uploadReceipt(o.id, { as: address, mime: f.type, dataBase64, auth: await sign.receipt(o.id, dataBase64) });
                    });
                }}
              />
              <button type="button" disabled={busy} onClick={() => file.current?.click()} className={PRIMARY}>
                {t("actUpload")}
              </button>
            </>
          )}
          {actions.includes("sendIou") && (
            <>
              {blocked && <RecipientBlockedNote />}
              <button
                type="button"
                disabled={busy || blocked}
                onClick={() =>
                  run(() =>
                    sendForOrder(o, async (txHash) =>
                      ramp.reportIouSent(o.id, { as: address, txHash, auth: await sign.iouSent(o.id, txHash) }),
                    ),
                  )
                }
                className={PRIMARY}
              >
                {t("actSendIou", { amount: usdt })}
              </button>
            </>
          )}
          {(actions.includes("sendIou") || actions.includes("reportIou")) && (
            <>
              <details className="rounded-md bg-surface p-md text-sm">
                <summary className="cursor-pointer text-muted">{t("alreadySent")}</summary>
                <p className="mt-sm text-xs text-muted">{t("alreadySentHint")}</p>
                <button type="button" disabled={busy} onClick={() => report()} className={`mt-sm ${QUIET}`}>
                  {t("actMarkSent")}
                </button>
              </details>
            </>
          )}
          {actions.includes("viewReceipt") && o.receiptId && (
            <button
              type="button"
              disabled={busy}
              onClick={() => run(() => sign.openReceipt(o.id, o.receiptId!))}
              className={QUIET}
            >
              {t("actViewReceipt")}
            </button>
          )}
          {actions.includes("cancel") && (
            <button type="button" disabled={busy} onClick={() => reject("confirmCancel")} className={DANGER}>
              {t("actCancel")}
            </button>
          )}
          {actions.includes("reject") && (
            <button type="button" disabled={busy} onClick={() => reject("confirmReject")} className={DANGER}>
              {t("actReject")}
            </button>
          )}
        </section>
      )}
      {error && <p className="text-sm text-danger">{error}</p>}

      <section className="rounded-lg bg-surface p-xl shadow-card">
        <p className="mb-md text-sm font-semibold text-foreground">{t("timeline")}</p>
        <Timeline steps={orderTimeline(o)} />
      </section>
    </Shell>
  );
}

/** /orders/rfq/:id — a quote request: wait for the desk, then accept its firm quote. */
export function RfqDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const t = useTranslations("v1orders");
  const tG = useTranslations("v1g1");
  const unit = useTranslations("common")("unit");
  const { address } = useAccount();
  const read = useSessionRead();
  const navigate = useNavigate();
  const now = useNowSec();
  const [method, setMethod] = useState<PayMethod>("card");
  const [bank, setBank] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const q = useQuery({
    queryKey: ["ramp", "rfq", id],
    enabled: !!address && !!id,
    queryFn: () => read(() => ramp.getRfq(id)),
    refetchInterval: (query) => ((query.state.data as { quote?: unknown } | undefined)?.quote ? false : 2500),
    retry: 1,
  });

  if (!address) return <Shell title={t("detailTitle")}><p className="rounded-md bg-surface p-lg text-sm text-muted">{t("connectFirst")}</p></Shell>;
  if (!q.data) return <Shell title={t("detailTitle")}><LoadState isLoading={q.isLoading} error={q.error} retry={() => q.refetch()} /></Shell>;

  const { rfq, quote } = q.data;
  const entry = { id: rfq.id, direction: rfq.direction, status: rfq.status, createdAt: rfq.createdAt, validUntil: quote?.validUntil, quoteCreatedAt: quote?.createdAt };
  const inbound = rfq.direction === "on-ramp";
  const next = rfqNext(entry, now);
  const canAccept = rfqActions(entry, now).includes("accept");
  const usdtRaw = quote?.usdtAmount ?? rfq.usdtAmount;
  const usdt = usdtRaw ? `${formatIou(BigInt(usdtRaw))} ${unit}` : "—";
  // Before the quote: the local amount, if that is what was asked for.
  const fiatRaw = quote?.fiatAmount ?? rfq.fiatAmount;
  const fiat = fiatRaw ? <FiatAmount value={fiatRaw} fiat={rfq.fiat} /> : "—";

  async function accept() {
    if (!quote) return;
    setError(null);
    setBusy(true);
    try {
      const order = await read(() => ramp.acceptQuote(quote.quoteId, inbound ? undefined : bank, method));
      navigate(`/orders/${order.id}`, { replace: true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title={t(inbound ? "dirIn" : "dirOut")}>
      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
        <div className="flex items-center justify-between gap-sm text-xs text-muted">
          <DeskTag sarraf={rfq.sarraf} />
          <StatusPill
            label={next.hint === "quoteExpired" ? t("status_rfqExpired") : t(quote ? "status_rfqQuoted" : "status_rfqPending")}
            tone={next.hint === "quoteExpired" ? "failed" : next.actor === "you" ? "you" : "open"}
          />
        </div>
        <Amounts rows={inbound ? [[t("youPay"), fiat], [t("youReceive"), usdt]] : [[t("youSend"), usdt], [t("youReceive"), fiat]]} />
        {canAccept && quote && (
          <p className="text-xs text-muted">{t("validFor", { seconds: Math.max(0, quote.validUntil - now) })}</p>
        )}
      </section>

      <Now actor={next.actor} hint={next.hint} />

      {canAccept && (
        <section data-testid="order-actions" className="flex flex-col gap-sm rounded-lg bg-surface p-xl shadow-card">
          <PayMethodPicker value={method} onChange={setMethod} label={tG(inbound ? "payMethodIn" : "payMethodOut")} />
          {!inbound && (
            <>
              <label className="mt-sm text-sm font-medium text-muted" htmlFor="rfq-bank">
                {method === "card" ? tG("cardLabel") : tG("ibanLabel")}
              </label>
              <textarea
                id="rfq-bank"
                dir="ltr"
                rows={2}
                value={bank}
                onChange={(e) => setBank(e.target.value)}
                placeholder={rfq.fiat !== "IRR" ? undefined : method === "card" ? "6037 0000 0000 0000" : "IR00 0000 0000 0000 0000 0000 00"}
                className="w-full rounded-md border border-border bg-surface-alt p-md text-sm text-foreground outline-none focus:border-focus"
              />
            </>
          )}
          <button type="button" disabled={busy || (!inbound && !bank.trim())} onClick={accept} className={`mt-sm ${PRIMARY}`}>
            {t("actAccept")}
          </button>
        </section>
      )}
      {next.hint === "quoteExpired" && (
        <Link href={inbound ? "/cash-in" : "/cash-out"} className={`${QUIET} text-center`}>
          {t("requestAgain")}
        </Link>
      )}
      {error && <p className="text-sm text-danger">{error}</p>}

      <section className="rounded-lg bg-surface p-xl shadow-card">
        <p className="mb-md text-sm font-semibold text-foreground">{t("timeline")}</p>
        <Timeline steps={rfqTimeline(entry, now)} />
      </section>
    </Shell>
  );
}

export default OrderDetailPage;
