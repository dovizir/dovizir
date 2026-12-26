"use client";

import { Link } from "react-router-dom";
import { useTranslations } from "next-intl";

/** Shown before sending, instead of letting the chain fail the transfer. */
export function RecipientBlockedNote({ self, href = "/recovery" }: { self?: boolean; href?: string }) {
  const t = useTranslations("recovery");
  return (
    <div role="alert" data-testid="limit-note" className="rounded-md bg-danger/10 p-md text-sm font-semibold text-danger">
      <p>{self ? t("limitSelf") : t("limitOther")}</p>
      {self && (
        <Link to={href} className="underline">
          {t("bannerCta")}
        </Link>
      )}
    </div>
  );
}
