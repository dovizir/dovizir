"use client";

import { useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useRampSession } from "@/lib/ramp-auth";
import { formatIou, parseIou, type Hex } from "@dovizir/sdk";
import { useRampSign } from "@/lib/hooks";
import { FiatAmount } from "@/components/fiat-amount";
import { fiatKeystroke, fiatUnit, formatFiatAmount, parseFiatInput, toTypedAmount } from "@/lib/fiat-amount";
import { toAsciiDigits } from "@/lib/ascii-digits";
import { deskSuggestedFiat, deskSuggestedHawala, ramp, wholeFiat, type RfqRecord } from "@/lib/ramp";
import { useRedeemBps } from "@/components/desk/issuance-fee";

/** Sarraf desk: incoming RFQs → sign & send a firm quote (indicative pre-fills). */
export default function DeskRfqPage() {
  const t = useTranslations("deskRamp.rfq");
  const tDir = useTranslations("ramp.direction");
  const { address } = useAccount();
  const session = useRampSession();

  const rfqs = useQuery({
    queryKey: ["ramp", "rfqs", address],
    enabled: !!address,
    refetchInterval: 4000,
    queryFn: () => session.wrap(() => ramp.listRfqs({ sarraf: address! })),
  });

  const list = rfqs.data?.rfqs ?? [];
  const pending = list.filter((r) => r.status === "pending");
  const quoted = list.filter((r) => r.status === "quoted");

  return (
    <div className="flex max-w-[48rem] flex-col gap-xl">
      <header>
        <div className="flex items-center justify-between gap-md">
          <h1 className="font-heading text-lg font-semibold text-foreground">{t("title")}</h1>
          <HelpLink audience="desk" article="remote" />
        </div>
        <p className="mt-xs text-sm text-muted">{t("subtitle")}</p>
      </header>

      {pending.length === 0 && quoted.length === 0 ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("empty")}</p>
      ) : (
        <>
          <ul className="flex flex-col gap-md">
            {pending.map((r) => (
              <RfqRow key={r.id} rfq={r} onQuoted={() => rfqs.refetch()} />
            ))}
          </ul>
          {quoted.length > 0 && (
            <section>
              <h2 className="mb-sm text-sm font-medium text-muted">{t("quoted")}</h2>
              <ul className="flex flex-col gap-sm">
                {quoted.map((r) => (
                  <li
                    key={r.id}
                    className="flex items-center justify-between rounded-md bg-surface p-md text-sm shadow-sm"
                  >
                    <span dir="ltr" className="font-mono text-xs text-muted">
                      {r.customer.slice(0, 10)}…
                    </span>
                    <span className="text-muted">{r.direction === "on-ramp" ? tDir("onRamp") : tDir("offRamp")}</span>
                    <span className="font-medium text-foreground">
                      {r.usdtAmount ? (
                        <bdi dir="ltr">{formatIou(BigInt(r.usdtAmount))}</bdi>
                      ) : (
                        <FiatAmount value={r.fiatAmount ?? ""} fiat={r.fiat} />
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function RfqRow({ rfq, onQuoted }: { rfq: RfqRecord; onQuoted: () => void }) {
  const t = useTranslations("deskRamp.rfq");
  const tDir = useTranslations("ramp.direction");
  const tCommon = useTranslations("common");
  const { address } = useAccount();
  const { signFirmQuote } = useRampSign();
  const unit = tCommon("unit");
  const locale = useLocale();
  const currency = fiatUnit(rfq.fiat, locale);
  const redeemBps = useRedeemBps();

  const rate = useQuery({
    queryKey: ["ramp", "rate", rfq.sarraf, rfq.fiat],
    retry: 0,
    queryFn: () => ramp.getRate(rfq.sarraf, rfq.fiat).catch(() => null),
  });

  // Indicative suggestion: on-ramp = sell rate on the gross; off-ramp = buy
  // rate on the amount net of the redeem fee (what the customer was shown).
  // A request may name the local amount instead ("I need 35,000 lira"): that
  // amount is then fixed, and the desk's price is the hawala it takes for it.
  const wantsFiat = rfq.usdtAmount ? null : wholeFiat(rfq.fiatAmount);
  const suggestedHawala = wantsFiat !== null ? deskSuggestedHawala(rfq.direction, rfq.fiatAmount, rate.data, redeemBps) : null;
  const [hawala, setHawala] = useState("");
  const typedHawala = hawala ? parseIou(hawala) : (suggestedHawala ?? 0n);

  const usdtBase = rfq.usdtAmount ? BigInt(rfq.usdtAmount) : typedHawala;
  const suggested = wantsFiat !== null ? null : deskSuggestedFiat(rfq.direction, usdtBase, rate.data, redeemBps);

  const [fiatAmount, setFiatAmount] = useState("");
  const [ttl, setTtl] = useState("180");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // `fiatAmount` is as typed (toman for IRR); `effectiveFiat` is what gets signed (rial).
  const suggestedTyped = suggested !== null ? toTypedAmount(suggested, rfq.fiat) : "";
  const effectiveFiat = wantsFiat !== null ? String(wantsFiat) : parseFiatInput(fiatAmount || suggestedTyped, rfq.fiat);
  const ready = !!effectiveFiat && usdtBase > 0n;

  async function send() {
    setError(null);
    if (!address || !effectiveFiat || usdtBase <= 0n) return;
    try {
      setBusy(true);
      const nonce = Math.floor(Date.now() / 1000);
      const signed = await signFirmQuote({
        sarraf: address as Hex,
        customer: rfq.customer as Hex,
        direction: rfq.direction,
        usdtAmount: usdtBase.toString(),
        fiatAmount: effectiveFiat,
        ttlSeconds: Number(ttl) || 180,
        nonce,
      });
      await ramp.answerRfq(rfq.id, signed);
      setSent(true);
      onQuoted();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-lg bg-surface p-lg shadow-card">
      <div className="mb-md flex flex-wrap items-center justify-between gap-sm text-sm">
        <span dir="ltr" className="font-mono text-xs text-muted">
          {t("customer")}: {rfq.customer.slice(0, 10)}…
        </span>
        <span className="rounded-pill bg-surface-alt px-md py-[2px] text-xs font-medium text-foreground">
          {rfq.direction === "on-ramp" ? tDir("onRamp") : tDir("offRamp")} · {currency}
        </span>
      </div>

      <div className="mb-md text-sm">
        <span className="text-muted">{t("wants")}: </span>
        <span data-testid="rfq-wants" className="font-bold text-foreground">
          {rfq.usdtAmount ? (
            <bdi dir="ltr">{formatIou(BigInt(rfq.usdtAmount))} {unit}</bdi>
          ) : (
            <FiatAmount value={rfq.fiatAmount ?? ""} fiat={rfq.fiat} />
          )}
        </span>
        {wantsFiat !== null && rfq.direction === "off-ramp" && (
          <p className="mt-xs text-xs text-muted">{t("needsExact")}</p>
        )}
      </div>

      {rate.data === null ? (
        <p className="text-xs text-warning-ink">{t("noRate")}</p>
      ) : (
        (suggested !== null || suggestedHawala !== null) && (
          <p className="mb-sm text-xs text-muted">
            {t("suggested")}:{" "}
            <span className="text-foreground">
              {suggestedHawala !== null ? (
                <bdi dir="ltr">{formatIou(suggestedHawala)} {unit}</bdi>
              ) : (
                <FiatAmount value={suggested!} fiat={rfq.fiat} approx />
              )}
            </span>
          </p>
        )
      )}

      <div className="flex flex-wrap items-end gap-md">
        {wantsFiat !== null ? (
          <label className="block">
            <span className="mb-xs block text-xs font-medium text-muted">
              {t("yourHawala")} ({unit})
            </span>
            <span className="flex items-center gap-xs">
              <input
                dir="ltr"
                inputMode="decimal"
                data-testid="rfq-hawala"
                value={hawala}
                placeholder={suggestedHawala !== null ? formatIou(suggestedHawala) : ""}
                onChange={(e) => {
                  // Whole cents: what is typed is exactly what the confirmation line shows.
                  const v = toAsciiDigits(e.target.value);
                  if (/^(\d+\.?\d{0,2})?$/.test(v)) setHawala(v);
                }}
                className="w-40 rounded-md border border-border bg-surface-alt px-md py-sm text-sm text-foreground outline-none focus:border-focus"
              />
              <span aria-hidden className="text-xs font-medium text-foreground">{unit}</span>
            </span>
          </label>
        ) : (
          <label className="block">
            <span className="mb-xs block text-xs font-medium text-muted">
              {t("yourFiat")} ({currency})
            </span>
            <span className="flex items-center gap-xs">
              <input
                dir="ltr"
                inputMode="numeric"
                value={fiatAmount}
                placeholder={suggestedTyped}
                onChange={(e) => {
                  const v = fiatKeystroke(e.target.value);
                  if (v !== null) setFiatAmount(v);
                }}
                className="w-40 rounded-md border border-border bg-surface-alt px-md py-sm text-sm text-foreground outline-none focus:border-focus"
              />
              <span aria-hidden className="text-xs font-medium text-foreground">{currency}</span>
            </span>
          </label>
        )}
        <label className="block">
          <span className="mb-xs block text-xs font-medium text-muted">{t("ttl")}</span>
          <input
            dir="ltr"
            inputMode="numeric"
            value={ttl}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "" || /^\d*$/.test(v)) setTtl(v);
            }}
            className="w-24 rounded-md border border-border bg-surface-alt px-md py-sm text-sm text-foreground outline-none focus:border-focus"
          />
        </label>
        <button
          type="button"
          disabled={busy || sent || !ready}
          onClick={send}
          className="rounded-pill bg-primary px-xl py-sm text-sm font-bold text-primary-foreground disabled:opacity-50"
        >
          {busy ? t("sending") : sent ? t("sent", { ttl }) : t("sendQuote")}
        </button>
      </div>
      {ready && !sent && (
        <p data-testid="sign-confirm" className="mt-md rounded-md border border-primary/40 bg-primary/5 p-md text-sm font-semibold text-foreground">
          {t("confirm", { usdt: `${formatIou(usdtBase)} ${unit}`, amount: formatFiatAmount(effectiveFiat!, rfq.fiat, locale) })}
        </p>
      )}
      {error && <p className="mt-sm text-sm text-danger">{error}</p>}
    </li>
  );
}
