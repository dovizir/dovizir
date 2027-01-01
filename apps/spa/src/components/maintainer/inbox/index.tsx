import { useTranslations } from "next-intl";

/** The Decisions tab of the maintainer app (/maintainer). */
export function MaintainerInbox() {
  const t = useTranslations("maintainer.nav");
  return <h2 className="font-heading text-lg font-semibold text-foreground">{t("decisions")}</h2>;
}
