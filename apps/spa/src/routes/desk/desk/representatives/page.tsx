/**
 * /desk/representatives: the sarraf appoints its branches and trusted shops as
 * representatives (ceiling, working amount, ways of paying, commission),
 * pauses them, sees what each holds, and co-signs their toman entries; sets
 * hawala aside for customers buying there (flow 2), asks for toman back, and
 * confirms the toman a representative sent.
 */
"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import type { TomanPayWay, TomanReceiveWay, TomanRepKind } from "@dovizir/sdk";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { Toman, useTomanErrorText } from "@/components/toman/ui";
import { SignEntries } from "@/components/toman/sign-entries";
import { DeskFloat } from "@/components/toman/desk-float";
import { TOMAN } from "@/lib/toman/flag";
import { parseTomanInput } from "@/lib/fiat-amount";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useLedger, useSarrafReps, useTomanSigner, type Figures, type SarrafRep } from "@/lib/toman/api";

const PAYS: TomanPayWay[] = ["card", "pol", "paya", "satna"];
const RECEIVES: TomanReceiveWay[] = ["pos", "transfer", "cash"];

function RepRow({ r }: { r: SarrafRep }) {
  const t = useTranslations("toman.desk");
  const locale = useLocale();
  const signer = useTomanSigner();
  const qc = useQueryClient();
  const errorText = useTomanErrorText();
  const ledger = useLedger(r.representative);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const f = r.figures && "held" in r.figures ? (r.figures as Figures) : null;

  async function pause() {
    setBusy(true);
    setError("");
    try {
      await signer.appoint(r.representative, { ...r, paused: !r.paused });
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-col gap-sm py-md" data-testid="reps-row" data-rep={r.representative.toLowerCase()}>
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-foreground">
            {r.handle ? <bdi dir="ltr">@{r.handle}</bdi> : null} · {t(`kind.${r.kind}`)}
            {r.paused ? ` · ${t("paused")}` : r.open ? ` · ${t("open")}` : ` · ${t("closed")}`}
          </span>
          <span className="block break-all font-mono text-xs text-muted" dir="ltr">
            {r.representative}
          </span>
        </span>
        <button type="button" className={btn2Cls} data-testid="reps-pause" disabled={busy} onClick={pause}>
          {r.paused ? t("resume") : t("pause")}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-sm text-xs">
        <p>
          <span className="block text-muted">{t("held")}</span>
          {f ? <Toman value={f.held} testId="reps-held" /> : "—"}
        </p>
        <p>
          <span className="block text-muted">{t("ready")}</span>
          {f ? <Toman value={f.readyToPay} /> : "—"}
        </p>
        <p>
          <span className="block text-muted">{t("ceiling")}</span>
          <Toman value={r.ceiling} />
        </p>
        <p>
          <span className="block text-muted">{t("working")}</span>
          <Toman value={r.workingAmount} />
        </p>
      </div>
      <p className="text-xs text-muted">
        {t("ways")}: {r.pays.map((p) => t(`pay.${p}`)).join(" · ")}
        {r.receives.length ? ` · ${r.receives.map((p) => t(`receive.${p}`)).join(" · ")}` : ""} · {t("commissionIs", { percent: new Intl.NumberFormat([locale, "en-US"], { maximumFractionDigits: 2 }).format(r.commissionBps / 100) })}
      </p>
      {r.figures && "tampered" in r.figures ? <Msg tone="danger">{t("tampered")}</Msg> : null}
      {TOMAN ? <DeskFloat r={r} /> : null}
      {ledger.data ? <SignEntries rep={r.representative} side="sarraf" entries={ledger.data.entries} testId="reps-entry" buttonId="reps-sign" /> : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </li>
  );
}

export default function DeskRepresentativesPage() {
  const t = useTranslations("toman.desk");
  const tv = useTranslations("v1d");
  const tu = useTranslations("v1ui");
  const errorText = useTomanErrorText();
  const signer = useTomanSigner();
  const qc = useQueryClient();
  const reps = useSarrafReps();
  const [who, setWho] = useState("");
  const target = useAccountInput(who);
  const [kind, setKind] = useState<TomanRepKind>("shop");
  const [ceiling, setCeiling] = useState("");
  const [working, setWorking] = useState("");
  const [pays, setPays] = useState<TomanPayWay[]>(["card", "pol"]);
  const [receives, setReceives] = useState<TomanReceiveWay[]>([]);
  const [bps, setBps] = useState("10");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const ceilingT = parseTomanInput(ceiling);
  const workingT = working.trim() === "" || working.trim() === "0" ? "0" : parseTomanInput(working);
  const bpsN = Number(bps);
  const ready = !busy && !!target.address && !!ceilingT && workingT !== null && pays.length > 0 && Number.isInteger(bpsN) && bpsN >= 0 && bpsN <= 100;

  const toggle = <T,>(list: T[], x: T, on: boolean) => (on ? [...new Set([...list, x])] : list.filter((y) => y !== x));

  async function appoint() {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await signer.appoint(target.address as Hex, { kind, ceiling: ceilingT!, workingAmount: workingT!, pays, receives, commissionBps: bpsN, paused: false });
      setSaved(true);
      setWho("");
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("appointTitle")} hint={t("appointHint")}>
        <div className="flex flex-col gap-md">
          <Field label={t("who")}>
            <input dir="ltr" data-testid="reps-appoint-who" className={inputCls} value={who} onChange={(e) => setWho(e.target.value)} placeholder={tu("handleOrAddress")} />
          </Field>
          {target.state === "notFound" || target.state === "invalid" ? <p className="text-xs text-danger">{t("noSuch")}</p> : null}
          {target.state === "notYours" ? <p className="text-xs text-danger">{tv("notYourMember")}</p> : null}
          <Field label={t("kindLabel")}>
            <select data-testid="reps-kind" className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as TomanRepKind)}>
              <option value="shop">{t("kind.shop")}</option>
              <option value="branch">{t("kind.branch")}</option>
            </select>
          </Field>
          <p className="text-xs text-muted">{kind === "shop" ? t("shopHint") : t("branchHint")}</p>
          <Field label={t("ceilingLabel")}>
            <input inputMode="numeric" dir="ltr" data-testid="reps-ceiling" className={inputCls} value={ceiling} onChange={(e) => setCeiling(e.target.value)} />
          </Field>
          <p className="text-xs text-muted">{t("ceilingHint")}</p>
          <Field label={t("workingLabel")}>
            <input inputMode="numeric" dir="ltr" data-testid="reps-working" className={inputCls} value={working} onChange={(e) => setWorking(e.target.value)} />
          </Field>
          <p className="text-xs text-muted">{t("workingHint")}</p>
          <fieldset className="flex flex-col gap-xs">
            <legend className="text-xs font-medium text-muted">{t("paysLabel")}</legend>
            {PAYS.map((p) => (
              <label key={p} className="flex items-center gap-sm text-sm">
                <input type="checkbox" data-testid={`reps-pays-${p}`} checked={pays.includes(p)} onChange={(e) => setPays(toggle(pays, p, e.target.checked))} /> {t(`pay.${p}`)}
              </label>
            ))}
          </fieldset>
          <fieldset className="flex flex-col gap-xs">
            <legend className="text-xs font-medium text-muted">{t("receivesLabel")}</legend>
            {RECEIVES.map((p) => (
              <label key={p} className="flex items-center gap-sm text-sm">
                <input type="checkbox" data-testid={`reps-receives-${p}`} checked={receives.includes(p)} onChange={(e) => setReceives(toggle(receives, p, e.target.checked))} /> {t(`receive.${p}`)}
              </label>
            ))}
          </fieldset>
          {receives.includes("pos") ? <Msg>{t("posRisks")}</Msg> : null}
          <Field label={t("commissionLabel")}>
            <input inputMode="numeric" dir="ltr" data-testid="reps-commission" className={inputCls} value={bps} onChange={(e) => setBps(e.target.value)} />
          </Field>
          <p className="text-xs text-muted">{t("commissionHint")}</p>
          <button type="button" className={btnCls} data-testid="reps-appoint" disabled={!ready} onClick={appoint}>
            {t("appoint")}
          </button>
          {saved ? <Msg tone="success">{t("saved")}</Msg> : null}
          {error ? <Msg tone="danger">{error}</Msg> : null}
        </div>
      </Card>

      <Card title={t("listTitle")}>
        {reps.isError ? (
          <Msg tone="danger">{errorText(reps.error)}</Msg>
        ) : !reps.data ? (
          <p className="text-sm text-muted">…</p>
        ) : reps.data.representatives.length === 0 ? (
          <p className="text-sm text-muted">{t("none")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {reps.data.representatives.map((r) => (
              <RepRow key={r.representative} r={r} />
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
