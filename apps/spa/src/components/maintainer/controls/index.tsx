import { useTranslations } from "next-intl";

/** The Controls tab of the maintainer app (/maintainer/controls). */
export function MaintainerControls() {
  const t = useTranslations("maintainer.nav");
  return <h2 className="font-heading text-lg font-semibold text-foreground">{t("controls")}</h2>;
}
