"use client";

import { useLocale } from "next-intl";
import { dirOf } from "@/i18n/config";
import { formatFiatAmount } from "@/lib/fiat-amount";

/** A stored fiat amount with its unit, isolated so it reads right inside either direction. */
export function FiatAmount({ value, fiat, approx }: { value: string | number | bigint; fiat: string; approx?: boolean }) {
  const locale = useLocale();
  return <bdi dir={dirOf(locale)}>{formatFiatAmount(value, fiat, locale, { approx })}</bdi>;
}
