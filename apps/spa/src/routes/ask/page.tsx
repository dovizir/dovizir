"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { MAX, missingField, sendSarrafRequest, withVisitorContact, type SarrafRequestInput } from "@/lib/ask/api";

const EMPTY: SarrafRequestInput = { city: "", sarrafName: "", sarrafContact: "", visitorContact: "", mayTellSarraf: false, topic: "" };
type State = "idle" | "busy" | "ok" | "errCity" | "errName" | "errLimit" | "errClosed" | "errFailed";

/**
 * /ask: for a person whose sarraf does not use Dovizir. They name the city and
 * the sarraf, and we contact the sarraf. Public: no wallet, outside the app
 * shells. Videos name this address, so it must not change.
 */
export default function AskPage() {
  const t = useTranslations("askSarraf");
  const [form, setForm] = useState(EMPTY);
  const [state, setState] = useState<State>("idle");
  const city = useRef<HTMLInputElement>(null);
  const sarrafName = useRef<HTMLInputElement>(null);

  const set = (field: Exclude<keyof SarrafRequestInput, "mayTellSarraf">) => (e: { target: { value: string } }) => {
    const { value } = e.target;
    setForm((f) => (field === "visitorContact" ? withVisitorContact(f, value) : { ...f, [field]: value }));
    if (state !== "busy") setState("idle");
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (state === "busy") return;
    const missing = missingField(form);
    if (missing) {
      setState(missing === "city" ? "errCity" : "errName");
      (missing === "city" ? city : sarrafName).current?.focus();
      return;
    }
    setState("busy");
    const r = await sendSarrafRequest(form);
    if (r === "ok") setForm(EMPTY);
    setState(r);
  }

  return (
    <div className="min-h-dvh">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-xl items-center justify-between gap-md px-lg py-md">
          <span className="flex min-w-0 items-center gap-xs font-heading text-lg font-semibold text-foreground">
            <img src="/logo.svg" alt="" width="24" height="24" className="block shrink-0" />
            <bdi>Dovizir</bdi>
          </span>
          <LocaleSwitcher />
        </div>
      </header>
      <main className="mx-auto flex max-w-xl flex-col gap-lg px-lg py-xl">
        <div>
          <h1 className="font-heading text-2xl font-bold text-foreground">{t("title")}</h1>
          <p className="mt-sm text-sm leading-relaxed text-muted">{t("intro")}</p>
        </div>
        <section className="rounded-lg bg-surface p-lg shadow-card">
          {state === "ok" ? (
            <div role="status" data-testid="ask-thanks" className="flex flex-col items-start gap-md">
              <div className="w-full">
                <Msg tone="success">{t("thanks")}</Msg>
              </div>
              <button type="button" className={btn2Cls} onClick={() => setState("idle")}>
                {t("another")}
              </button>
            </div>
          ) : (
            <form noValidate onSubmit={submit} className="flex flex-col gap-md" data-testid="ask-form">
              <Text label={t("city")} error={state === "errCity" ? t("errCity") : undefined}>
                <input ref={city} name="city" dir="auto" autoComplete="address-level2" required aria-invalid={state === "errCity"}
                  maxLength={MAX.city} className={inputCls} value={form.city} onChange={set("city")} />
              </Text>
              <Text label={t("sarrafName")} error={state === "errName" ? t("errName") : undefined}>
                <input ref={sarrafName} name="sarrafName" dir="auto" autoComplete="off" required aria-invalid={state === "errName"}
                  maxLength={MAX.sarrafName} className={inputCls} value={form.sarrafName} onChange={set("sarrafName")} />
              </Text>
              <Text label={t("sarrafContact")} optional={t("optional")}>
                <input name="sarrafContact" dir="auto" autoComplete="off" maxLength={MAX.sarrafContact} className={inputCls}
                  value={form.sarrafContact} onChange={set("sarrafContact")} />
              </Text>
              <Text label={t("visitorContact")} optional={t("optional")}>
                <input name="visitorContact" dir="auto" autoComplete="off" maxLength={MAX.visitorContact} className={inputCls}
                  value={form.visitorContact} onChange={set("visitorContact")} />
              </Text>
              {form.visitorContact.trim() ? (
                <div data-testid="ask-may-tell">
                  <label className="flex min-h-11 items-center gap-sm text-sm text-foreground">
                    <input name="mayTellSarraf" type="checkbox" className="h-5 w-5 shrink-0" aria-describedby="may-tell-hint"
                      checked={form.mayTellSarraf} onChange={(e) => setForm((f) => ({ ...f, mayTellSarraf: e.target.checked }))} />
                    <span>{t("mayTell")}</span>
                  </label>
                  <p id="may-tell-hint" className="text-xs leading-relaxed text-muted">{t("mayTellHint")}</p>
                </div>
              ) : null}
              {/* The spam trap: off screen, out of the tab order and hidden from screen readers. */}
              <div aria-hidden="true" className="pointer-events-none fixed top-0 h-px w-px overflow-hidden opacity-0">
                <input name="topic" tabIndex={-1} autoComplete="off" value={form.topic} onChange={set("topic")} />
              </div>
              <p className="text-xs leading-relaxed text-muted">{t("privacy")}</p>
              {state === "errLimit" || state === "errClosed" || state === "errFailed" ? (
                <div role="alert">
                  <Msg tone="danger">{t(state)}</Msg>
                </div>
              ) : null}
              <button type="submit" className={btnCls} disabled={state === "busy"}>
                {state === "busy" ? t("sending") : t("submit")}
              </button>
            </form>
          )}
        </section>
      </main>
    </div>
  );
}

/** A label, its control, and what is wrong with it right below. */
function Text({ label, optional, error, children }: { label: string; optional?: string; error?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-xs">
      <span className="text-sm font-medium text-foreground">
        {label}
        {optional ? <span className="font-normal text-muted"> ({optional})</span> : null}
      </span>
      {children}
      {error ? (
        <span role="alert" className="text-sm text-danger">
          {error}
        </span>
      ) : null}
    </label>
  );
}
