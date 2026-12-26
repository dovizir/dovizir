"use client";

import { useQuery } from "@tanstack/react-query";
import { pickSarraf, ramp, type IndicativeRateRecord, type SarrafSource } from "@/lib/ramp";
import { indexer } from "@/lib/indexer";
import { SARRAF_SLUG_RE } from "@dovizir/sdk";
import { useSarrafBySlug } from "@/lib/directory";
import { useSarraf } from "./use-sarraf";

/**
 * The sarraf a member's money surfaces talk to, and that sarraf's posted
 * indicative rate for `fiat` (from the indexer's /rates board).
 *
 * `override` is the `?sarraf=` picked on /rates (its slug); without one it is the
 * member's own sponsoring sarraf. `rate` is null when nothing is posted —
 * callers then show no fiat figure at all (never a 0).
 *
 * The override is honoured ONLY for a sarraf certified on-chain: a link
 * naming any other address (a phishing "desk") falls back to the member's
 * own sarraf, and `overrideRejected` says so.
 */
export function useMyRate(fiat = "IRR", override?: string | null) {
  const own = useSarraf();
  const slug = override && SARRAF_SLUG_RE.test(override) ? override : null;
  const bySlug = useSarrafBySlug(slug);
  const wanted = pickSarraf(slug ? bySlug.data?.address : override, null).sarraf;
  const cert = useQuery<boolean>({
    queryKey: ["sarraf-certified", wanted.toLowerCase()],
    enabled: !!wanted,
    retry: 0,
    staleTime: 60_000,
    queryFn: ({ signal }) => indexer.sarraf(wanted, signal).then((v) => v.certifiedOnChain === true),
  });
  const overrideOk = !!wanted && cert.data === true;
  const { sarraf, source } = pickSarraf(overrideOk ? wanted : null, own.sarraf);
  if (wanted && cert.isFetched && !overrideOk) {
    console.warn(`[dovizir] ignoring ?sarraf=${wanted}: not a certified sarraf`);
  }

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
    /** A `?sarraf=` was given but is not a certified sarraf (or could not be checked). */
    overrideRejected: (!!slug && bySlug.isError) || (!!wanted && cert.isFetched && !overrideOk),
    /** Still finding out who the member's sarraf is (or whether the override is certified). */
    sarrafLoading: (source === "none" && own.isLoading) || (!!slug && bySlug.isLoading) || (!!wanted && cert.isLoading),
    rate: q.data ?? null,
    rateLoading: !!sarraf && q.isLoading,
  };
}
