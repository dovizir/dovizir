"use client";

import { useQuery } from "@tanstack/react-query";
import { pickSarraf, ramp, type IndicativeRateRecord, type SarrafSource } from "@/lib/ramp";
import { useSarraf } from "./use-sarraf";

/**
 * The sarraf a member's money surfaces talk to, and that sarraf's posted
 * indicative rate for `fiat` (from the indexer's /rates board).
 *
 * `override` is the `?sarraf=` picked on /rates; without one it is the
 * member's own sponsoring sarraf. `rate` is null when nothing is posted —
 * callers then show no fiat figure at all (never a 0).
 */
export function useMyRate(fiat = "IRR", override?: string | null) {
  const own = useSarraf();
  const { sarraf, source } = pickSarraf(override, own.sarraf);

  const q = useQuery<IndicativeRateRecord | null>({
    queryKey: ["ramp", "rate", sarraf, fiat],
    enabled: !!sarraf,
    retry: 0,
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: () => ramp.getRate(sarraf, fiat).catch(() => null),
  });

  return {
    sarraf,
    source: source as SarrafSource,
    /** Still finding out who the member's sarraf is. */
    sarrafLoading: source === "none" && own.isLoading,
    rate: q.data ?? null,
    rateLoading: !!sarraf && q.isLoading,
  };
}
