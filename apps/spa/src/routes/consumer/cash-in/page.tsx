import { defaultFiat } from "@/lib/fiat";
import { HelpLink } from "@/components/help/help-link";
"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { orderExpired } from "@/lib/order-timeline";
import { PayBy } from "../orders/shared";
import { useRampAuth, useRampSession } from "@/lib/ramp-auth";
import { formatIou, parseIou } from "@dovizir/sdk";
import { AmountField } from "@/components/amount-field";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { NotDeployedBanner } from "@/components/not-deployed-banner";
import { NoSarraf, PayMethodPicker, SarrafLine } from "@/components/v1g1-ramp-bits";
import { useMyRate } from "@/lib/hooks/use-my-rate";
import {
  fileToBase64,
  indicativeFiat,
  ramp,
  type OrderRecord,
  type PayMethod,
} from "@/lib/ramp";
import { FiatAmount } from "@/components/fiat-amount";
import { formatFiatAmount } from "@/lib/fiat-amount";

function useNowSec(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function CashInInner() {
  const t = useTranslations("ramp.cashIn");
  const tc = useTranslations("ramp.common");
  const tStatus = useTranslations("ramp.status");
  const tCommon = useTranslations("common");
  const tG = useTranslations("v1g1");
  const tO = useTranslations("v1orders");
  const params = useSearchParams();
  const { address, isConnected } = useAccount();
  const sign = useRampAuth();
  const session = useRampSession();
  const unit = tCommon("unit");
  const nowSec = useNowSec();

  const locale = useLocale();

  const fiat = params.get("fiat") ?? defaultFiat(locale);
  // Default to the member's own sarraf; ?sarraf= (picked on /rates) overrides.
  const my = useMyRate(fiat, params.get("sarraf"));
  const sarraf = my.sarraf;

  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<PayMethod>("card");
  const [rfqId, setRfqId] = useState<string | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Before any money changes hands: could this account receive the amount at all?
  const selfBlocked = useRecipientBlocked(address, amount ? parseIouSafe(amount) : 0n);
  const fileInput = useRef<HTMLInputElement>(null);

  const rfq = useQuery({
    queryKey: ["ramp", "rfq", rfqId],
    enabled: !!rfqId && !orderId,
    refetchInterval: 2500,
    queryFn: () => session.wrap(() => ramp.getRfq(rfqId!)),
  });

  const order = useQuery<{ order: OrderRecord }>({
    queryKey: ["ramp", "order", orderId],
    enabled: !!orderId,
    refetchInterval: 2500,
    queryFn: () => session.wrap(() => ramp.getOrder(orderId!)),
  });

  const quote = rfq.data?.quote;
  const secondsLeft = quote ? quote.validUntil - nowSec : 0;
  const expired = !!quote && secondsLeft <= 0;
  const o = order.data?.order;

  async function requestQuote() {
    setError(null);
    if (!address) return setError(tc("connectFirst"));
    try {
      setBusy(true);
      const usdtAmount = parseIou(amount).toString();
      const created = await session.wrap(() =>
        ramp.createRfq({
          sarraf,
          customer: address,
          direction: "on-ramp",
          fiat,
          usdtAmount,
        }),
      );
      setRfqId(created.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function accept() {
    if (!quote) return;
    setError(null);
    try {
      setBusy(true);
      const created = await session.wrap(() => ramp.acceptQuote(quote.quoteId, undefined, method));
      setOrderId(created.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File) {
    if (!o || !address) return;
    setError(null);
    try {
      setBusy(true);
      const dataBase64 = await fileToBase64(file);
      await ramp.uploadReceipt(o.id, { as: address, mime: file.type, dataBase64, auth: await sign.receipt(o.id, dataBase64) });
      await order.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const suggested =
    my.rate && amount ? indicativeFiat(parseIouSafe(amount), my.rate.sellRate) : null;

  return (
    <div className="flex flex-col gap-xl">
      <NotDeployedBanner />
      <header>
        <div className="flex items-center justify-between gap-md">
          <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
          <HelpLink audience="customer" article="cash" />
        </div>
        <p className="mt-xs text-sm text-muted">{t("subtitle", { unit })}</p>
        <Link href="/orders" data-testid="my-orders-link" className="tap-link text-sm text-primary underline">
          {tO("myOrders")}
        </Link>
      </header>

      {my.overrideRejected && (
        <p data-testid="override-rejected" role="alert" className="rounded-md border border-warning/40 bg-warning/10 p-md text-sm text-foreground">
          {tO("overrideRejected")}
        </p>
      )}

      {!sarraf ? (
        <NoSarraf loading={my.sarrafLoading} text={tG("noSarrafYet")} />
      ) : !orderId ? (
        <section className="rounded-lg bg-surface p-xl shadow-card">
          <SarrafLine sarraf={sarraf} source={my.source} fiat={fiat} resetHref="/cash-in" />
          <AmountField value={amount} onChange={setAmount} id="cashin-amount" />
          {selfBlocked && <RecipientBlockedNote self />}
          {suggested !== null ? (
            <p className="mt-sm text-xs text-muted">
              {t("indicativeQuote", { fiat: formatFiatAmount(suggested, fiat, locale, { approx: true }) })}
            </p>
          ) : (
            !my.rateLoading && !my.rate && (
              <p className="mt-sm text-xs text-muted">{tc("noSarrafRate")}</p>
            )
          )}

          <PayMethodPicker
            value={method}
            onChange={setMethod}
            disabled={!!rfqId}
            label={tG("payMethodIn")}
          />

          {!quote ? (
            <button
              type="button"
              disabled={!isConnected || !amount || busy || !!rfqId || selfBlocked}
              onClick={requestQuote}
              className="mt-lg w-full rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
            >
              {rfqId ? t("quotePending") : busy ? tc("requesting") : t("requestQuote")}
            </button>
          ) : (
            <div className="mt-lg rounded-md border border-primary/40 bg-primary/5 p-lg">
              <p className="text-sm font-semibold text-primary">{t("firmQuote")}</p>
              <div className="mt-sm flex items-center justify-between text-sm">
                <span className="text-muted">{t("youReceive")}</span>
                <span dir="ltr" className="font-bold text-foreground">
                  {formatIou(BigInt(quote.usdtAmount))} {unit}
                </span>
              </div>
              <div className="mt-xs flex items-center justify-between text-sm">
                <span className="text-muted">{t("youPay")}</span>
                <span className="font-bold text-foreground">
                  <FiatAmount value={quote.fiatAmount} fiat={fiat} />
                </span>
              </div>
              <p className={`mt-sm text-xs ${expired ? "text-danger" : "text-muted"}`}>
                {expired ? t("expired") : t("validFor", { seconds: Math.max(0, secondsLeft) })}
              </p>
              <button
                type="button"
                disabled={expired || busy}
                onClick={accept}
                className="mt-md w-full rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                {t("accept")}
              </button>
            </div>
          )}
        </section>
      ) : (
        <section className="rounded-lg bg-surface p-xl shadow-card">
          <div className="mb-md flex items-center justify-between">
            <p className="text-sm font-semibold text-foreground">{t("payTitle")}</p>
            <span className="rounded-pill bg-surface-alt px-md py-[2px] text-xs font-medium text-foreground">
              {o ? tStatus(o.status) : "…"}
            </span>
          </div>

          {o?.status === "SETTLED" ? (
            <p className="rounded-md bg-success/10 p-lg text-sm text-success">
              {t("settled", { unit })}
            </p>
          ) : o?.status === "FIAT_CLAIMED" ? (
            <p className="rounded-md bg-primary/5 p-lg text-sm text-muted">{t("receiptUploaded")}</p>
          ) : o && orderExpired(o, nowSec) ? (
            <p className="text-sm text-danger">{tO("hint_quoteExpired")}</p>
          ) : (
            <>
              {o && <PayBy order={o} now={nowSec} />}
              <p className="text-sm text-muted">{t("payHint")}</p>
              <p data-testid="order-pay-method" className="mt-sm text-xs text-muted">
                {tG("payMethodIn")}: {tG(`method_${o?.payMethod ?? method}`)}
              </p>
              <div className="mt-md rounded-md bg-surface-alt p-md">
                <p className="text-xs font-medium text-muted">{t("bankDetails")}</p>
                {o?.sarrafBank ? (
                  <p dir="ltr" className="mt-xs text-sm text-foreground">
                    {o.sarrafBank}
                  </p>
                ) : (
                  <p className="mt-xs text-sm text-muted">{t("bankPending")}</p>
                )}
              </div>
              <div className="mt-sm flex items-center justify-between text-sm">
                <span className="text-muted">{t("youPay")}</span>
                <span className="font-bold text-foreground">
                  {o ? <FiatAmount value={o.fiatAmount} fiat={o.fiat} /> : "…"}
                </span>
              </div>

              <input
                ref={fileInput}
                type="file"
                accept="image/*,application/pdf"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void upload(f);
                }}
              />
              <button
                type="button"
                disabled={busy || !o?.sarrafBank}
                onClick={() => fileInput.current?.click()}
                className="mt-lg w-full rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                {t("uploadReceipt")}
              </button>
            </>
          )}
        </section>
      )}

      {error && <p className="text-sm text-danger">{error}</p>}
    </div>
  );
}

function parseIouSafe(v: string): bigint {
  try {
    return parseIou(v);
  } catch {
    return 0n;
  }
}

export default function CashInPage() {
  return (
    <Suspense>
      <CashInInner />
    </Suspense>
  );
}
