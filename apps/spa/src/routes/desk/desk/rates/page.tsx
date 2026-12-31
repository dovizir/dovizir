import { CORRIDORS, defaultFiat, type Corridor } from "@/lib/fiat";
import { HelpLink } from "@/components/help/help-link";
"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { rateCostWarning, rateSpreadBps, type Hex } from "@dovizir/sdk";
import { TOMAN } from "@/lib/toman/flag";
import { useRampSign } from "@/lib/hooks";
import { FiatAmount } from "@/components/fiat-amount";
import { fiatKeystroke, fiatUnit, formatFiatAmount, parseFiatInput } from "@/lib/fiat-amount";
import { ramp, type IndicativeRateRecord } from "@/lib/ramp";


/** Sarraf desk: set/update the signed indicative buy/sell rate per corridor. */
export default function DeskRatesPage() {
  const t = useTranslations("deskRamp.rates");
  const tCommon = useTranslations("common");
  const { address, isConnected } = useAccount();
  const { signIndicativeRate } = useRampSign();
  const unit = tCommon("unit");

  const locale = useLocale();

  const [fiat, setFiat] = useState<Corridor>(defaultFiat(locale));
  const [buyRate, setBuyRate] = useState("");
  const [sellRate, setSellRate] = useState("");
  const [minUsdt, setMinUsdt] = useState("10");
  const [maxUsdt, setMaxUsdt] = useState("50000");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [costOk, setCostOk] = useState(false);
  const tt = useTranslations("toman.large");

  const current = useQuery<IndicativeRateRecord | null>({
    queryKey: ["ramp", "rate", address, fiat],
    enabled: !!address,
    refetchInterval: 8000,
    retry: 0,
    queryFn: () => ramp.getRate(address!, fiat).catch(() => null),
  });

  // Typed in toman for IRR; `buy`/`sell` are what gets signed (rial).
  const buy = parseFiatInput(buyRate, fiat);
  const sell = parseFiatInput(sellRate, fiat);
  const currency = fiatUnit(fiat, locale);
  // Toman through representatives costs about 0.6% a round trip (commissions, Dovizir's fee, the banks'): warn before a narrower spread is published.
  const costWarn = TOMAN && fiat === "IRR" && !!buy && !!sell && rateCostWarning(BigInt(buy), BigInt(sell));
  const spread = buy && sell ? rateSpreadBps(BigInt(buy), BigInt(sell)) : null;

  async function publish() {
    setError(null);
    setDone(false);
    if (!address || !buy || !sell) return;
    try {
      setBusy(true);
      const nonce = Math.floor(Date.now() / 1000);
      const signed = await signIndicativeRate({
        sarraf: address as Hex,
        fiat,
        buyRate: buy,
        sellRate: sell,
        minUsdt,
        maxUsdt,
        nonce,
      });
      await ramp.postRate(signed);
      setDone(true);
      await current.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const c = current.data;

  return (
    <div className="flex max-w-[42rem] flex-col gap-xl">
      <header>
        <div className="flex items-center justify-between gap-md">
          <h1 className="font-heading text-lg font-semibold text-foreground">{t("title")}</h1>
          <HelpLink audience="desk" article="rates" />
        </div>
        <p className="mt-xs text-sm text-muted">{t("subtitle")}</p>
      </header>

      {/* corridor picker */}
      <div className="flex gap-sm">
        {CORRIDORS.map((code) => (
          <button
            key={code}
            type="button"
            onClick={() => setFiat(code)}
            className={`rounded-pill px-lg py-sm text-sm font-medium ${
              fiat === code ? "bg-primary text-primary-foreground" : "bg-surface text-muted"
            }`}
          >
            {fiatUnit(code, locale)}
          </button>
        ))}
      </div>

      {/* current record */}
      <section className="rounded-lg bg-surface p-lg shadow-card">
        <p className="text-xs font-medium text-muted">{t("current")}</p>
        {c ? (
          <div className="mt-sm grid grid-cols-2 gap-md text-sm">
            <div>
              <span className="text-muted">{t("buyRate", { unit, currency })}: </span>
              <span className="font-bold text-foreground">
                <FiatAmount value={c.buyRate} fiat={c.fiat} />
              </span>
            </div>
            <div>
              <span className="text-muted">{t("sellRate", { unit, currency })}: </span>
              <span className="font-bold text-foreground">
                <FiatAmount value={c.sellRate} fiat={c.fiat} />
              </span>
            </div>
            <div className="col-span-2 text-xs text-muted" dir="ltr">
              {c.minUsdt}–{c.maxUsdt} {unit}
            </div>
          </div>
        ) : (
          <p className="mt-sm text-sm text-muted">{t("none")}</p>
        )}
      </section>

      {/* setter */}
      <section className="rounded-lg bg-surface p-lg shadow-card">
        <div className="grid grid-cols-2 gap-md">
          <Field label={t("buyRate", { unit, currency })} suffix={currency} value={buyRate} onChange={setBuyRate} />
          <Field label={t("sellRate", { unit, currency })} suffix={currency} value={sellRate} onChange={setSellRate} />
          <Field label={t("minUsdt", { unit })} value={minUsdt} onChange={setMinUsdt} />
          <Field label={t("maxUsdt", { unit })} value={maxUsdt} onChange={setMaxUsdt} />
        </div>
        {buy && sell && (
          <p data-testid="sign-confirm" className="mt-md rounded-md border border-primary/40 bg-primary/5 p-md text-sm font-semibold text-foreground">
            {t("confirm", { unit, buy: formatFiatAmount(buy, fiat, locale), sell: formatFiatAmount(sell, fiat, locale) })}
          </p>
        )}
        {costWarn ? (
          <div data-testid="rate-cost-warning" className="mt-md flex flex-col gap-sm rounded-md border border-danger/50 bg-danger/5 p-md text-sm text-foreground">
            <p className="font-semibold text-danger">{tt("costWarnTitle", { pct: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format((spread ?? 0) / 100) })}</p>
            <p>{tt("costWarnBody")}</p>
            <label className="flex items-start gap-sm">
              <input type="checkbox" data-testid="rate-cost-ok" checked={costOk} onChange={(e) => setCostOk(e.target.checked)} />
              <span>{tt("costWarnOk")}</span>
            </label>
          </div>
        ) : null}
        <p className="mt-md text-xs text-muted">{t("signHint")}</p>
        <button
          type="button"
          data-testid="rate-publish"
          disabled={!isConnected || !buy || !sell || busy || (costWarn && !costOk)}
          onClick={publish}
          className="mt-md rounded-pill bg-primary px-xl py-sm text-sm font-bold text-primary-foreground disabled:opacity-50"
        >
          {busy ? t("publishing") : t("sign")}
        </button>
        {done && <p className="mt-sm text-sm text-success">{t("published", { fiat: currency })}</p>}
        {error && <p className="mt-sm text-sm text-danger">{error}</p>}
      </section>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  suffix,
}: {
  suffix?: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <label className="block">
      <span className="mb-xs block text-xs font-medium text-muted">{label}</span>
      <span className="flex items-center gap-xs">
        <input
          dir="ltr"
          inputMode="numeric"
          value={value}
          onChange={(e) => {
            const v = fiatKeystroke(e.target.value);
            if (v !== null) onChange(v);
          }}
          className="w-full min-w-0 rounded-md border border-border bg-surface-alt px-md py-sm text-sm text-foreground outline-none focus:border-focus"
        />
        {suffix && <span aria-hidden className="shrink-0 text-xs font-medium text-foreground">{suffix}</span>}
      </span>
    </label>
  );
}
