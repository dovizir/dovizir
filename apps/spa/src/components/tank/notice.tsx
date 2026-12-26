"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { setSponsorMessages } from "@/lib/embedded/sponsor-message";
import { useSarraf } from "@/lib/hooks/use-sarraf";
import { useTank } from "@/lib/tank/use-tank";

/** A member whose sarraf's balance is empty is told before trying to send. */
export function MemberTankNotice() {
  const t = useTranslations("tank");
  const text = t("memberEmpty");
  // send.ts throws the same words if a send is tried anyway.
  useEffect(() => setSponsorMessages({ tankEmpty: text }), [text]);
  const { sarraf } = useSarraf();
  const tank = useTank(sarraf).data;
  if (tank?.level !== "empty") return null;
  return (
    <p className="rounded-md bg-danger/10 p-md text-sm text-danger" role="status" data-testid="member-tank-empty">
      {text}
    </p>
  );
}

/** On every desk screen but the dashboard's own panel. */
export function DeskTankNotice() {
  const t = useTranslations("tank");
  const text = t("deskEmptyError");
  useEffect(() => setSponsorMessages({ tankEmpty: text }), [text]);
  const { address } = useAccount();
  const tank = useTank(address).data;
  if (!tank || tank.level === "ok") return null;
  return (
    <Link href="/desk#fuel" className="rounded-md bg-danger/10 p-md text-sm text-danger underline" data-testid="desk-tank-notice">
      {tank.level === "empty" ? t("deskBanner") : t("deskBannerLow")}
    </Link>
  );
}
