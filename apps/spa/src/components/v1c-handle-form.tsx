"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { isValidHandle } from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { DirectoryError, scrub, useHandleAction, useMe } from "@/lib/directory";

/** "@handle" once set; otherwise the claim form (signed by the wallet, kept off chain). */
export function V1cHandleCard() {
  const t = useTranslations("v1c");
  const { address } = useAccount();
  const { deployed } = useAddresses();
  const me = useMe();
  const act = useHandleAction();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"" | "handleFailed" | "handleRetry">("");

  if (!deployed || !address) return null;
  if (me.handle) {
    return (
      <section className="rounded-md bg-surface p-lg shadow-sm">
        <p className="text-xs text-muted">{t("yourHandle")}</p>
        <p className="text-lg font-bold text-primary" dir="ltr" data-testid="my-handle">@{me.handle}</p>
      </section>
    );
  }

  const v = value.trim().toLowerCase();
  async function claim() {
    setBusy(true);
    setError("");
    try {
      await act("claim", v);
    } catch (e) {
      console.error("handle claim failed:", scrub((e as Error)?.message ?? String(e)));
      // Already has one (claimed on another device): learn it, else say so.
      const got = await me.show().catch(() => null);
      const taken = e instanceof DirectoryError && e.detail === "unavailable";
      setError(got?.handle ? "" : taken ? "handleFailed" : "handleRetry");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-sm rounded-md bg-surface p-lg shadow-sm">
      <h2 className="text-sm font-medium text-foreground">{t("chooseHandle")}</h2>
      <div className="flex items-center gap-sm rounded-md border border-border bg-surface-alt px-lg py-sm" dir="ltr">
        <span className="text-muted">@</span>
        <input
          value={value}
          maxLength={32}
          onChange={(e) => setValue(e.target.value)}
          className="w-full bg-transparent text-sm text-foreground outline-none"
          aria-label={t("handle")}
        />
      </div>
      <p className={`text-xs ${v && !isValidHandle(v) ? "text-danger" : "text-muted"}`}>{t("handleRules")}</p>
      {error && <p className="text-xs text-danger">{t(error)}</p>}
      <button
        type="button"
        onClick={claim}
        disabled={!isValidHandle(v) || busy}
        className="rounded-pill bg-primary py-sm text-sm font-bold text-primary-foreground disabled:opacity-50"
      >
        {busy ? "…" : t("claimHandle")}
      </button>
      {/* A new phone has not been told yet: one tap signs in and asks. */}
      {!me.known && (
        <button type="button" onClick={() => void me.show().catch(() => undefined)} className="min-h-[44px] text-sm font-medium text-primary">
          {t("haveHandle")}
        </button>
      )}
    </section>
  );
}
