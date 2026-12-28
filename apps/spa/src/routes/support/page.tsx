"use client";

import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { Card, Field, Msg, btnCls, inputCls } from "@/components/v1d-ui";
import { parsePledgeUsd, sendPledge } from "@/lib/support/api";

type State = "idle" | "busy" | "ok" | "errEmail" | "errAmount" | "errConsent" | "errLimit" | "errFailed";

/**
 * The donor page: what Dovizir is for, what has been given, what is needed, and
 * a pledge (not a payment) if the deposit charge falls short. Public: no wallet,
 * no chain reads, outside both app shells.
 */
export default function SupportPage() {
  const t = useTranslations("support");
  return (
    <div className="min-h-dvh">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-md px-lg py-md">
          <span className="flex min-w-0 items-center gap-xs font-heading text-lg font-semibold text-foreground">
            <img src="/logo.svg" alt="" width="24" height="24" className="block shrink-0" />
            <bdi>Dovizir</bdi>
          </span>
          <LocaleSwitcher />
        </div>
      </header>
      <main className="mx-auto flex max-w-2xl flex-col gap-lg px-lg py-xl">
        <div>
          <h1 className="font-heading text-2xl font-bold text-foreground">{t("title")}</h1>
          <p className="mt-sm text-sm text-muted">{t("intro")}</p>
        </div>
        <Section title={t("missionTitle")} lines={[t("mission")]} />
        <Section title={t("orgTitle")} lines={[t("orgSarraf"), t("orgBacking"), t("orgCharity")]} />
        <Section title={t("moneyTitle")} lines={[t("money"), t("moneyCap")]} />
        <Section title={t("givenTitle")} lines={[t("given")]} />
        <Section title={t("needTitle")} lines={[t("needServers"), t("needGap")]} />
        <PledgeForm />
      </main>
    </div>
  );
}

function Section({ title, lines }: { title: string; lines: string[] }) {
  return (
    <Card title={title}>
      <div className="flex flex-col gap-sm text-sm leading-relaxed text-foreground">
        {lines.map((l) => (
          <p key={l}>{l}</p>
        ))}
      </div>
    </Card>
  );
}

function PledgeForm() {
  const t = useTranslations("support");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [consent, setConsent] = useState(false);
  const [state, setState] = useState<State>("idle");

  async function submit(e: FormEvent) {
    e.preventDefault();
    const amountUsd = parsePledgeUsd(amount);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setState("errEmail");
    if (amountUsd === null) return setState("errAmount");
    if (!consent) return setState("errConsent");
    setState("busy");
    const r = await sendPledge({
      email: email.trim(),
      amountUsd,
      consent: true,
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    });
    setState(r === "ok" ? "ok" : r === "limit" ? "errLimit" : "errFailed");
  }

  return (
    <Card title={t("formTitle")} hint={t("formHint")}>
      {state === "ok" ? (
        <div data-testid="pledge-thanks">
          <Msg tone="success">{t("thanks")}</Msg>
        </div>
      ) : (
        <form noValidate onSubmit={submit} className="flex flex-col gap-md" data-testid="pledge-form">
          <Field label={t("name")}>
            <input name="name" dir="auto" autoComplete="name" maxLength={100} className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t("email")}>
            <input name="email" type="email" dir="ltr" autoComplete="email" maxLength={254} className={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Field label={t("amount")}>
            <input name="amount" inputMode="numeric" dir="ltr" maxLength={14} className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label={t("note")}>
            <textarea name="note" dir="auto" rows={3} maxLength={1000} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <label className="flex items-start gap-sm text-sm text-foreground">
            <input name="consent" type="checkbox" className="mt-1 shrink-0" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>{t("consent")}</span>
          </label>
          {state !== "idle" && state !== "busy" ? (
            <div role="alert">
              <Msg tone="danger">{t(state)}</Msg>
            </div>
          ) : null}
          <button type="submit" className={btnCls} disabled={state === "busy"}>
            {state === "busy" ? t("sending") : t("submit")}
          </button>
        </form>
      )}
    </Card>
  );
}
