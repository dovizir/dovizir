import { CORRIDORS, defaultFiat, type Corridor } from "@/lib/fiat";
"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { FiatAmount } from "@/components/fiat-amount";
import { fiatUnit } from "@/lib/fiat-amount";
import { ramp, type IndicativeRateRecord } from "@/lib/ramp";
import { sarrafSlug } from "@dovizir/sdk";
import { indexer } from "@/lib/indexer";
import { sarrafLabel } from "@/lib/directory";


/** A desk on the board: its certified name, else its slug. */
function DeskName({ sarraf }: { sarraf: string }) {
  const profile = useQuery({
    queryKey: ["sarraf-profile", sarraf],
    queryFn: () => indexer.sarrafProfile(sarraf),
    staleTime: 5 * 60_000,
    retry: 0,
  }).data?.profile;
  return (
    <span dir="auto" className="text-xs font-medium text-muted">
      {sarrafLabel(sarraf, profile?.name)}
    </span>
  );
}

/** Consumer rates board: per-sarraf indicative buy/sell for each corridor. */
export default function RatesPage() {
  const t = useTranslations("ramp.board");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const [fiat, setFiat] = useState<Corridor>(defaultFiat(locale));
  const unit = tCommon("unit");

  const rates = useQuery<{ rates: IndicativeRateRecord[] }>({
    queryKey: ["ramp", "rates", fiat],
    refetchInterval: 15_000,
    retry: 1,
    queryFn: () => ramp.listRates(fiat),
  });

  const list = rates.data?.rates ?? [];

  return (
    <div className="flex flex-col gap-xl">
      <header>
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <p className="mt-xs text-sm text-muted">{t("subtitle")}</p>
      </header>

      {/* indicative disclaimer — this is guidance, not an executable price */}
      <div className="rounded-md bg-warning/10 p-md text-xs text-warning-ink">
        <span className="font-semibold">{t("indicative")}</span> · {t("indicativeNote")}
      </div>

      {/* corridor tabs */}
      <div className="flex gap-sm">
        {CORRIDORS.map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => setFiat(c)}
            className={`rounded-pill px-lg py-sm text-sm font-medium ${
              fiat === c ? "bg-primary text-primary-foreground" : "bg-surface text-muted"
            }`}
          >
            {fiatUnit(c, locale)}
          </button>
        ))}
      </div>

      {list.length === 0 ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("empty")}</p>
      ) : (
        <ul className="flex flex-col gap-md">
          {list.map((r) => (
            <li key={`${r.sarraf}-${r.fiat}`} className="rounded-lg bg-surface p-lg shadow-card">
              <div className="mb-md flex items-center justify-between">
                <DeskName sarraf={r.sarraf} />
                <span className="text-[10px] text-muted">
                  {t("updated")} {new Date(r.updatedAt * 1000).toLocaleDateString(locale)}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-md">
                <div className="rounded-md bg-success/5 p-md">
                  <p className="text-xs font-medium text-success">{t("buyRate")}</p>
                  <p className="mt-xs font-heading text-lg font-bold text-foreground">
                    <FiatAmount value={r.buyRate} fiat={r.fiat} />
                  </p>
                  <p className="text-[10px] text-muted">{t("perUnit", { unit })}</p>
                </div>
                <div className="rounded-md bg-primary/5 p-md">
                  <p className="text-xs font-medium text-primary">{t("sellRate")}</p>
                  <p className="mt-xs font-heading text-lg font-bold text-foreground">
                    <FiatAmount value={r.sellRate} fiat={r.fiat} />
                  </p>
                  <p className="text-[10px] text-muted">{t("perUnit", { unit })}</p>
                </div>
              </div>

              <p className="mt-md text-[11px] text-muted">
                {t("size")}: {t("sizeHint", { min: r.minUsdt, max: r.maxUsdt, unit })}
              </p>

              <div className="mt-md flex gap-sm">
                <Link
                  href={`/cash-in?sarraf=${sarrafSlug(r.sarraf)}&fiat=${r.fiat}`}
                  className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-pill bg-primary text-sm font-bold text-primary-foreground"
                >
                  {t("cashIn")}
                </Link>
                <Link
                  href={`/cash-out?sarraf=${sarrafSlug(r.sarraf)}&fiat=${r.fiat}`}
                  className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-pill border border-primary text-sm font-bold text-primary"
                >
                  {t("cashOut")}
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
