"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import type { TxState } from "@/lib/v1d/use-v1d";

export function Card({ title, children, hint, help }: { title?: string; hint?: string; help?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg bg-surface p-lg shadow-card">
      {title && help ? (
        <div className="mb-xs flex items-start justify-between gap-md">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {help}
        </div>
      ) : title ? (
        <h2 className="mb-xs text-base font-semibold text-foreground">{title}</h2>
      ) : null}
      {hint ? <p className="mb-md text-xs text-muted">{hint}</p> : null}
      {children}
    </section>
  );
}

/** A visible label above a control (a placeholder alone vanishes once typed). */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-xs">
      <span className="text-xs font-medium text-muted">{label}</span>
      {children}
    </label>
  );
}

export const inputCls =
  "w-full rounded-md border border-border bg-surface-alt px-md py-sm text-sm text-foreground";
export const btnCls =
  "rounded-md bg-primary px-lg py-sm text-sm font-semibold text-white disabled:opacity-50";
export const btn2Cls =
  "rounded-md border border-border px-lg py-sm text-sm font-medium text-foreground disabled:opacity-50";

export function TxStatus({ state }: { state: TxState }) {
  const t = useTranslations("v1d");
  if (state.status === "idle") return null;
  const tone =
    state.status === "done" ? "text-success" : state.status === "error" ? "text-danger" : "text-muted";
  return (
    <p className={`mt-sm text-xs ${tone}`} dir="auto">
      {state.status === "pending" ? (state.hash ? t("txMining") : t("txWaiting")) : null}
      {state.status === "done" ? t("txDone") : null}
      {state.status === "error" ? `${t("txFailed")}: ${state.error}` : null}
      {state.hash ? (
        <span dir="ltr" className="ms-sm font-mono">
          {state.hash.slice(0, 10)}…
        </span>
      ) : null}
    </p>
  );
}

export function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-md py-xs text-sm">
      <span className="text-muted">{label}</span>
      <span dir="ltr" className="font-medium text-foreground">
        {value}
      </span>
    </div>
  );
}

export function Msg({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "danger" | "success" }) {
  const c = tone === "danger" ? "bg-danger/10 text-danger" : tone === "success" ? "bg-success/10 text-success" : "bg-surface-alt text-muted";
  return <p className={`rounded-md p-md text-sm ${c}`}>{children}</p>;
}
