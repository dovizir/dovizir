import { useTranslations } from "next-intl";

/** What the desk checked before it adds somebody. Nothing is chosen for it: "" until it says. */
export type CheckLevel = "" | "1" | "2";

export function CheckLevelSelect({ value, onChange, testid }: { value: CheckLevel; onChange: (v: CheckLevel) => void; testid: string }) {
  const t = useTranslations("v1g2");
  return (
    <select
      aria-label={t("pick")}
      data-testid={testid}
      className="w-full min-w-0 rounded-md sm:w-auto border border-border bg-surface-alt px-sm py-xs text-sm text-foreground"
      value={value}
      onChange={(e) => onChange(e.target.value as CheckLevel)}
    >
      <option value="" disabled>{t("pick")}</option>
      <option value="1">{t("check1")}</option>
      <option value="2">{t("check2")}</option>
    </select>
  );
}
