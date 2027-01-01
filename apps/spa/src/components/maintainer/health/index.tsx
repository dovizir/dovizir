import { useTranslations } from "next-intl";

/** The Health tab of the maintainer app (/maintainer/health). */
export function MaintainerHealth() {
  const t = useTranslations("maintainer.nav");
  return <h2 className="font-heading text-lg font-semibold text-foreground">{t("health")}</h2>;
}
