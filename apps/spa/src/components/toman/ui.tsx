"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { FiatAmount } from "@/components/fiat-amount";
import { tomanToStored } from "@/lib/fiat-amount";
import { TomanError } from "@/lib/toman/api";

/** A whole-toman figure from the toman API, with its unit. */
export function Toman({ value, testId }: { value: string | bigint; testId?: string }) {
  return (
    <span data-testid={testId} data-toman={String(value)}>
      <FiatAmount value={tomanToStored(value)} fiat="IRR" />
    </span>
  );
}

/** USDT base units, as the app writes them everywhere. */
export function Usdt({ value }: { value: string | bigint }) {
  return <bdi dir="ltr">{formatIou(BigInt(value))} USDT</bdi>;
}

export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** "4:59" until `until` (unix seconds); "0:00" once past. */
export function Countdown({ until, testId }: { until: number; testId?: string }) {
  const now = useNow();
  const locale = useLocale();
  const left = Math.max(0, until - now);
  const nf = new Intl.NumberFormat([locale, "en-US"], { minimumIntegerDigits: 2 });
  const mf = new Intl.NumberFormat([locale, "en-US"]);
  return (
    <bdi dir="ltr" data-testid={testId} className="font-mono font-semibold">
      {mf.format(Math.floor(left / 60))}:{nf.format(left % 60)}
    </bdi>
  );
}

/** A refusal from the toman routes in the person's words (never the raw message). */
export function useTomanErrorText() {
  const t = useTranslations("toman.err");
  return (e: unknown): string => {
    if (e instanceof TomanError) {
      const known = [
        "refused",
        "name-not-checked",
        "name-void",
        "per-deal",
        "customer-7d",
        "representative-paused",
        "closed",
        "no-rate",
        "method-not-offered",
        "card-invalid",
        "sheba-invalid",
        "no-data-key",
        "evidence-used",
        "no-such-representative",
      ];
      if (e.code && known.includes(e.code)) return t(e.code as "refused");
      if (e.status === 401) return t("signIn");
      if (e.status === 429) return t("slowDown");
    }
    return t("generic");
  };
}
