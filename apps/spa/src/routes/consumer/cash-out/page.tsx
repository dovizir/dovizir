import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { defaultFiat } from "@/lib/fiat";
import { HelpLink } from "@/components/help/help-link";
"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { orderExpired } from "@/lib/order-timeline";
import { PayBy, useNowSec } from "../orders/shared";
import { useRampAuth, useRampSession } from "@/lib/ramp-auth";
import { formatIou, parseIou, type Hex } from "@dovizir/sdk";
import { AmountField } from "@/components/amount-field";
import { NotDeployedBanner } from "@/components/not-deployed-banner";
import { useSend } from "@/lib/hooks";
import { NoSarraf, PayMethodPicker, SarrafLine } from "@/components/v1g1-ramp-bits";
import { useMyRate } from "@/lib/hooks/use-my-rate";
import {
  cashOutBreakdown,
  ramp,
  type CashOutBreakdown,
  type OrderRecord,
  type PayMethod,
} from "@/lib/ramp";
import { useRedeemBps, useRedeemPct } from "@/components/desk/issuance-fee";
import { FiatAmount } from "@/components/fiat-amount";
import { formatFiatAmount } from "@/lib/fiat-amount";

/** Gross → redeem fee → net, the same math ReservePool.redeem applies. */
function FeeRows({ b, unit, testid }: { b: CashOutBreakdown; unit: string; testid?: string }) {
  const tG = useTranslations("v1g1");
  const feePct = useRedeemPct();
  return (
    <dl data-testid={testid} className="mt-sm flex flex-col gap-xs rounded-md bg-surface-alt p-md text-sm">
      <div className="flex items-center justify-between">
        <dt className="text-muted">{tG("feeLabel", { feePct })}</dt>
        <dd data-testid="cashout-fee" dir="ltr" className="font-medium text-danger">
          −{formatIou(b.fee)} {unit}
        </dd>
      </div>
      <div className="flex items-center justify-between border-t border-border pt-xs">
        <dt className="font-medium text-foreground">{tG("netLabel")}</dt>
        <dd data-testid="cashout-net" dir="ltr" className="font-bold text-foreground">
          {formatIou(b.net)} {unit}
        </dd>
      </div>
    </dl>
  );
}

function CashOutInner() {
  const t = useTranslations("ramp.cashOut");
  const tc = useTranslations("ramp.common");
  const tStatus = useTranslations("ramp.status");
  const tCommon = useTranslations("common");
  const tG = useTranslations("v1g1");
  const tO = useTranslations("v1orders");
  const nowSec = useNowSec();
  const bps = useRedeemBps();
  const feePct = useRedeemPct();
  const params = useSearchParams();
  const { address, isConnected } = useAccount();
  const sign = useRampAuth();
  const session = useRampSession();
  const { sendForOrder } = useSend();
  const unit = tCommon("unit");

  const locale = useLocale();

  const fiat = params.get("fiat") ?? defaultFiat(locale);
  // Default to the member's own sarraf; ?sarraf= (picked on /rates) overrides.
  const my = useMyRate(fiat, params.get("sarraf"));
  const sarraf = my.sarraf;

  const [amount, setAmount] = useState("");
  const [bank, setBank] = useState("");
  const [method, setMethod] = useState<PayMethod>("card");
  const [rfqId, setRfqId] = useState<string | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
  const o = order.data?.order;
  const blocked = useRecipientBlocked(o && o.status === "QUOTED" ? (o.sarraf as Hex) : null, o ? BigInt(o.usdtAmount) : 0n);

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
          direction: "off-ramp",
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
      const created = await session.wrap(() => ramp.acceptQuote(quote.quoteId, bank, method));
      setOrderId(created.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function sendIou() {
    if (!o || !address) return;
    setError(null);
    try {
      setBusy(true);
      await sendForOrder(o, async (txHash) =>
        ramp.reportIouSent(o.id, { as: address, txHash, auth: await sign.iouSent(o.id, txHash) }),
      );
      await order.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // The fee comes off what is cashed out; the indicative fiat is for the net.
  const breakdown = amount ? cashOutBreakdown(parseIouSafe(amount), my.rate?.buyRate, bps) : null;
  const suggested = breakdown?.fiatNet ?? null;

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
          <SarrafLine sarraf={sarraf} source={my.source} fiat={fiat} resetHref="/cash-out" />
          <AmountField value={amount} onChange={setAmount} id="cashout-amount" />
          {breakdown && breakdown.gross > 0n && (
            <FeeRows b={breakdown} unit={unit} testid="cashout-breakdown" />
          )}
          {suggested !== null ? (
            <p className="mt-sm text-xs text-muted">
              {t("indicativeQuote", { fiat: formatFiatAmount(suggested, fiat, locale, { approx: true }) })}
            </p>
          ) : (
            !my.rateLoading && !my.rate && (
              <p className="mt-sm text-xs text-muted">{tc("noSarrafRate")}</p>
            )
          )}
          <p className="mt-xs text-xs text-muted">{tG("feeNote", { feePct })}</p>

          <PayMethodPicker
            value={method}
            onChange={setMethod}
            disabled={!!rfqId}
            label={tG("payMethodOut")}
          />

          <label className="mt-md block text-sm font-medium text-muted" htmlFor="cashout-bank">
            {method === "card" ? tG("cardLabel") : tG("ibanLabel")}
          </label>
          <p className="text-xs text-muted">{t("yourBankHint")}</p>
          <p className="text-xs text-muted">
            {method === "card" ? tG("cardPlaceholder") : tG("ibanPlaceholder")}
          </p>
          <input
            id="cashout-bank"
            dir="ltr"
            type="text"
            inputMode={method === "card" ? "numeric" : "text"}
            autoComplete="off"
            value={bank}
            onChange={(e) => setBank(e.target.value)}
            // A format example, not prose: prose in an LTR box scrambles in RTL locales.
            placeholder={fiat !== "IRR" ? undefined : method === "card" ? "6037 0000 0000 0000" : "IR00 0000 0000 0000 0000 0000 00"}
            className="mt-xs w-full rounded-md border border-border bg-surface-alt p-md text-sm text-foreground outline-none focus:border-focus"
          />

          {!quote ? (
            <button
              type="button"
              disabled={!isConnected || !amount || !bank || busy || !!rfqId}
              onClick={requestQuote}
              className="mt-lg w-full rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
            >
              {rfqId ? tc("requesting") : busy ? tc("requesting") : t("requestQuote")}
            </button>
          ) : (
            <div className="mt-lg rounded-md border border-primary/40 bg-primary/5 p-lg">
              <p className="text-sm font-semibold text-primary">{t("firmQuote")}</p>
              <div className="mt-sm flex items-center justify-between text-sm">
                <span className="text-muted">{t("youSend")}</span>
                <span dir="ltr" className="font-bold text-foreground">
                  {formatIou(BigInt(quote.usdtAmount))} {unit}
                </span>
              </div>
              <FeeRows b={cashOutBreakdown(BigInt(quote.usdtAmount), undefined, bps)} unit={unit} testid="quote-breakdown" />
              <div className="mt-xs flex items-center justify-between text-sm">
                <span className="text-muted">{t("youReceive")}</span>
                <span className="font-bold text-foreground">
                  <FiatAmount value={quote.fiatAmount} fiat={fiat} />
                </span>
              </div>
              <p className="mt-xs text-xs text-muted">
                {tG("payMethodOut")}: {tG(`method_${method}`)}
              </p>
              <button
                type="button"
                disabled={busy}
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
            <p className="text-sm font-semibold text-foreground">{t("title")}</p>
            <span className="rounded-pill bg-surface-alt px-md py-[2px] text-xs font-medium text-foreground">
              {o ? tStatus(o.status) : "…"}
            </span>
          </div>

          {o?.status === "SETTLED" ? (
            <p className="rounded-md bg-success/10 p-lg text-sm text-success">{t("settled")}</p>
          ) : o?.status === "IOU_SENT" ? (
            <p className="rounded-md bg-primary/5 p-lg text-sm text-muted">{t("iouSent")}</p>
          ) : o && orderExpired(o, nowSec) ? (
            <p className="text-sm text-danger">{tO("hint_quoteExpired")}</p>
          ) : (
            <>
              {o && <PayBy order={o} now={nowSec} />}
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted">{t("youSend")}</span>
                <span dir="ltr" className="font-bold text-foreground">
                  {o ? formatIou(BigInt(o.usdtAmount)) : "…"} {unit}
                </span>
              </div>
              {o && <FeeRows b={cashOutBreakdown(BigInt(o.usdtAmount), undefined, bps)} unit={unit} />}
              <p data-testid="order-pay-method" className="mb-md mt-xs text-xs text-muted">
                {tG("payMethodOut")}: {tG(`method_${o?.payMethod ?? method}`)}
              </p>
              {blocked && <RecipientBlockedNote />}
              <button
                type="button"
                disabled={busy || blocked}
                onClick={sendIou}
                className="w-full rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                {t("sendIou", { unit })}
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

export default function CashOutPage() {
  return (
    <Suspense>
      <CashOutInner />
    </Suspense>
  );
}
