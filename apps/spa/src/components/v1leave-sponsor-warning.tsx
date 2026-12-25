"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { indexer } from "@/lib/indexer";
import { useSponsorCheck } from "@/lib/v1c/hooks";

export function shortAddr(a: string) {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** A sarraf's display name: its profile name while certified, else a short address. */
export function useSarrafLabel(addr: string | null | undefined) {
  const profile = useQuery({
    queryKey: ["sarraf-profile", addr],
    queryFn: () => indexer.sarrafProfile(addr as string),
    enabled: !!addr,
    staleTime: 5 * 60_000,
    retry: false,
  }).data?.profile;
  return addr ? profile?.name ?? shortAddr(addr) : "";
}

/**
 * Joining needs no consent on chain, so a sarraf other than the one whose
 * invite the user accepted can add the account first. When that happened,
 * say so plainly: this sarraf is not the one you chose, recovery was NOT
 * switched on for it, and you can leave it (Security page).
 */
export function V1leaveSponsorWarning({ showLink = true }: { showLink?: boolean }) {
  const t = useTranslations("v1leave");
  const { status, sponsor, invited } = useSponsorCheck();
  const actual = useSarrafLabel(status === "mismatch" ? sponsor : null);
  const chosen = useSarrafLabel(status === "mismatch" ? invited : null);
  if (status !== "mismatch") return null;
  return (
    <section role="alert" data-testid="sponsor-mismatch" className="flex flex-col gap-sm rounded-lg border-2 border-danger bg-danger/10 p-lg">
      <h2 className="text-base font-bold text-danger">{t("mismatchTitle")}</h2>
      <p className="text-sm text-foreground">{t("mismatchBody", { invited: chosen, actual })}</p>
      <p className="text-sm text-foreground">{t("mismatchRecoveryOff", { actual })}</p>
      {showLink && (
        <Link href="/security#leave" className="rounded-pill bg-danger py-md text-center text-sm font-bold text-white">
          {t("mismatchCta")}
        </Link>
      )}
    </section>
  );
}
