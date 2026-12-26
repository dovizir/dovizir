"use client";

import { useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";

export const card = "flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card";
export const primary = "rounded-pill bg-primary px-lg py-md text-sm font-bold text-primary-foreground disabled:opacity-50";
export const outline = "rounded-pill border border-primary px-lg py-sm text-sm font-medium text-primary disabled:opacity-50";
export const danger = "rounded-pill border border-danger px-lg py-sm text-sm font-medium text-danger disabled:opacity-50";
export const input = "w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none focus:border-focus";

/** One recovery method: what it is, whether it is on, and its risk, in that order. */
export function Method({ id, title, state, what, risk, children }: {
  id: string;
  title: string;
  state: "on" | "off" | "none";
  what: string;
  risk: string;
  children?: ReactNode;
}) {
  const t = useTranslations("recovery");
  return (
    <section id={id} data-testid={`method-${id}`} data-state={state} className={card}>
      <div className="flex items-start justify-between gap-md">
        <h2 className="text-base font-bold text-foreground">{title}</h2>
        {state !== "none" && (
          <span className={`shrink-0 rounded-pill px-md py-xs text-xs font-bold ${state === "on" ? "bg-success/10 text-success" : "bg-surface-alt text-muted"}`}>
            {state === "on" ? t("on") : t("off")}
          </span>
        )}
      </div>
      <p className="text-sm text-muted">{what}</p>
      <p className="rounded-md border-s-4 border-danger bg-danger/10 p-md text-sm text-foreground">
        <b>{t("risk")} </b>
        {risk}
      </p>
      {children}
    </section>
  );
}

/** One async action at a time, with a plain failure line. */
export function useAction() {
  const t = useTranslations("recovery");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      const m = (e as Error)?.message ?? String(e);
      console.error("[recovery]", m);
      setError(
        /wrong or expired/.test(m) ? t("wrongCode")
        : /too many|429/.test(m) ? t("limited")
        : /not a member|AA31|AA33/.test(m) ? t("needsSarraf")
        : m === "passkeys-required" ? t("needsPasskey")
        : t("failed"),
      );
      return false;
    } finally {
      setBusy(false);
    }
  }
  const note = error ? <p role="alert" className="text-sm text-danger">{error}</p> : null;
  return { busy, run, note };
}
