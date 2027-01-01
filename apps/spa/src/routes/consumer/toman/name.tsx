/**
 * /my-name: is my name checked, by which sarraf, when — and how to get it
 * checked. Only a certified sarraf's check counts: told first when mine is not.
 */
"use client";

import { useLocale, useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { Card, Msg, btn2Cls } from "@/components/v1d-ui";
import { useTomanErrorText } from "@/components/toman/ui";
import { useMyName } from "@/lib/toman/api";

export default function MyNamePage() {
  const t = useTranslations("toman.name");
  const locale = useLocale();
  const errorText = useTomanErrorText();
  const q = useMyName();
  const n = q.data;
  const by = n?.by ? (n.by.name ?? (n.by.handle ? `@${n.by.handle}` : null)) : null;
  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
      <Card>
        {q.isError ? (
          <Msg tone="danger">{errorText(q.error)}</Msg>
        ) : !n ? (
          <p className="text-sm text-muted">…</p>
        ) : (
          <div className="flex flex-col gap-md" data-testid="toman-name" data-checked={n.checked ? "1" : "0"}>
            {n.sarrafNotCertified ? (
              <div className="flex flex-col gap-md" data-testid="toman-name-not-certified">
                <Msg tone="danger">{t("notCertified")}</Msg>
                <p className="text-sm text-foreground">{t("notCertifiedWhy")}</p>
              </div>
            ) : null}
            {n.checked ? (
              <>
                <Msg tone="success">{t("checked")}</Msg>
                {n.name ? (
                  <p className="text-lg font-semibold text-foreground" dir="auto">
                    {n.name}
                  </p>
                ) : null}
                <p className="text-sm text-muted">
                  {t("checkedBy", { sarraf: by ?? "—", method: t(n.method === "service" ? "service" : "inPerson") })}
                </p>
                {n.checkedAt ? <p className="text-xs text-muted">{t("when", { date: new Date(n.checkedAt * 1000).toLocaleDateString(locale) })}</p> : null}
                <p className="text-sm text-muted">{t("whoSees")}</p>
              </>
            ) : n.sarrafNotCertified ? null : (
              <>
                <Msg tone="danger">{n.void ? t("void") : t("notChecked")}</Msg>
                <p className="text-sm text-foreground">{t("why")}</p>
                <ol className="list-decimal ps-lg text-sm text-foreground">
                  <li>{t("step1")}</li>
                  <li>{t("step2")}</li>
                  <li>{t("step3")}</li>
                </ol>
              </>
            )}
          </div>
        )}
      </Card>
      <Link to="/sell-toman" className={`${btn2Cls} text-center`}>
        {t("back")}
      </Link>
    </div>
  );
}
