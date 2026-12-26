"use client";

import { sarrafSlug } from "@dovizir/sdk";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { fiatUnit } from "@/lib/fiat-amount";
import { indexer } from "@/lib/indexer";
import { PAY_METHODS, type PayMethod, type SarrafSource } from "@/lib/ramp";

/** Who this cash-in/out talks to: the member's own sarraf, or one picked on /rates. */
export function SarrafLine({
  sarraf,
  source,
  fiat,
  resetHref,
}: {
  sarraf: string;
  source: SarrafSource;
  fiat: string;
  /** Where "use my sarraf" goes when an override is active (same page, no ?sarraf=). */
  resetHref?: string;
}) {
  const t = useTranslations("v1g1");
  const locale = useLocale();
  const name = useQuery({
    queryKey: ["sarraf-profile", sarraf],
    queryFn: () => indexer.sarrafProfile(sarraf),
    enabled: !!sarraf,
    staleTime: 5 * 60_000,
    retry: 0,
  }).data?.profile?.name;

  return (
    <div data-testid="ramp-sarraf" data-source={source} className="mb-sm flex flex-wrap items-center gap-x-sm text-xs text-muted">
      <span>{source === "override" ? t("chosenSarraf") : t("yourSarraf")}:</span>
      {name ? (
        <span className="font-medium text-foreground">{name}</span>
      ) : (
        <span dir="ltr" className="font-mono">
          {sarrafSlug(sarraf)}
        </span>
      )}
      <span className="rounded-pill bg-surface-alt px-sm">{fiatUnit(fiat, locale)}</span>
      <span className="ms-auto flex gap-sm">
        {source === "override" && resetHref && (
          <Link href={resetHref} className="tap-link -my-[14px] text-primary underline">
            {t("useMySarraf")}
          </Link>
        )}
        <Link href="/rates" className="tap-link -my-[14px] text-primary underline">
          {t("compareRates")}
        </Link>
      </span>
    </div>
  );
}

/** Card-to-card or bank transfer — carried on the order as `payMethod`. */
export function PayMethodPicker({
  value,
  onChange,
  disabled,
  label,
}: {
  value: PayMethod;
  onChange: (m: PayMethod) => void;
  disabled?: boolean;
  label: string;
}) {
  const t = useTranslations("v1g1");
  return (
    <fieldset className="mt-lg" disabled={disabled}>
      <legend className="mb-xs text-sm font-medium text-muted">{label}</legend>
      <div className="grid grid-cols-2 gap-sm" role="radiogroup">
        {PAY_METHODS.map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={value === m}
            data-testid={`pay-method-${m}`}
            onClick={() => onChange(m)}
            className={`rounded-pill px-md py-sm text-sm font-medium disabled:opacity-50 ${
              value === m
                ? "bg-primary text-primary-foreground"
                : "bg-surface-alt text-foreground"
            }`}
          >
            {t(`method_${m}`)}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/** The member has no sponsoring sarraf yet (or we are still finding out). */
export function NoSarraf({ loading, text }: { loading: boolean; text: string }) {
  if (loading) return <p className="rounded-md bg-surface p-lg text-sm text-muted">…</p>;
  return (
    <p data-testid="no-sarraf" className="rounded-md bg-surface p-lg text-sm text-muted">
      {text}
    </p>
  );
}
