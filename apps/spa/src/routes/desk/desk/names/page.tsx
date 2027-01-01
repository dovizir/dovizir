/**
 * /desk/names: the sarraf checks a member's name in person (the ID card in
 * hand), signs it, and the app keeps it encrypted. No check, no toman deal; and
 * only a certified sarraf's check counts.
 */
"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { Card, Field, Msg, btnCls, inputCls } from "@/components/v1d-ui";
import { useTomanErrorText } from "@/components/toman/ui";
import { useSarrafState } from "@/components/v1d-ledger";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useNameOf, useTomanSigner } from "@/lib/toman/api";

export default function DeskNamesPage() {
  const t = useTranslations("toman.desk");
  const tu = useTranslations("v1ui");
  const tv = useTranslations("v1d");
  const locale = useLocale();
  const errorText = useTomanErrorText();
  const signer = useTomanSigner();
  const qc = useQueryClient();
  const [who, setWho] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const target = useAccountInput(who);
  const status = useNameOf(target.address?.toLowerCase());
  const notCertified = useSarrafState().data?.certified === false;
  const clean = name.trim().replace(/\s+/g, " ");
  const ready = !busy && !notCertified && !!target.address && clean.length > 0 && clean.length <= 100;

  async function check() {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await signer.checkName(target.address as Hex, clean);
      setSaved(true);
      setName("");
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const s = status.data;
  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("namesTitle")} hint={t("namesHint")}>
        <div className="flex flex-col gap-md">
          {notCertified ? (
            <div data-testid="names-not-certified">
              <Msg tone="danger">{t("notCertified")}</Msg>
            </div>
          ) : null}
          <Field label={t("member")}>
            <input dir="ltr" data-testid="names-who" className={inputCls} value={who} onChange={(e) => setWho(e.target.value)} placeholder={tu("handleOrAddress")} />
          </Field>
          {target.state === "notFound" || target.state === "invalid" ? <p className="text-xs text-danger">{t("noSuch")}</p> : null}
          {target.state === "notYours" ? <p className="text-xs text-danger">{tv("notYourMember")}</p> : null}
          {status.isError ? <Msg tone="danger">{errorText(status.error)}</Msg> : null}
          {s ? (
            <div data-testid="names-status" data-checked={s.checked ? "1" : "0"}>
              {s.checked ? (
                <Msg tone="success">
                  {t("checkedAs", { name: s.name ?? "—", date: s.checkedAt ? new Date(s.checkedAt * 1000).toLocaleDateString(locale) : "—" })}
                </Msg>
              ) : (
                <Msg>{s.void ? t("nameVoid") : t("notChecked")}</Msg>
              )}
            </div>
          ) : null}
          <Field label={t("nameOnId")}>
            <input dir="auto" data-testid="names-name" className={inputCls} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          </Field>
          <ol className="list-decimal ps-lg text-xs text-muted">
            <li>{t("namesStep1")}</li>
            <li>{t("namesStep2")}</li>
            <li>{t("namesStep3")}</li>
          </ol>
          <button type="button" className={btnCls} data-testid="names-check" disabled={!ready} onClick={check}>
            {t("checkSign")}
          </button>
          {saved ? <Msg tone="success">{t("nameSaved")}</Msg> : null}
          {error ? <Msg tone="danger">{error}</Msg> : null}
        </div>
      </Card>
    </div>
  );
}
