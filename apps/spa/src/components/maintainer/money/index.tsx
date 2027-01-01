import { useTranslations } from "next-intl";

/** The Money tab of the maintainer app (/maintainer/money). */
export function MaintainerMoney() {
  const t = useTranslations("maintainer.nav");
  return <h2 className="font-heading text-lg font-semibold text-foreground">{t("money")}</h2>;
}
