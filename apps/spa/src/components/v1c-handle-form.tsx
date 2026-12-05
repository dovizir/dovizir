"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useWriteContract } from "wagmi";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { handleRegistryAbi, isValidHandle } from "@/lib/v1c/abis";
import { useMyHandle } from "@/lib/v1c/hooks";

/** "@handle" once set; otherwise the claim form. Renders nothing when HandleRegistry is not deployed. */
export function V1cHandleCard() {
  const t = useTranslations("v1c");
  const { addresses } = useAddresses();
  const { handle, loading, refetch, enabled } = useMyHandle();
  const { writeContractAsync } = useWriteContract();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  if (!enabled || loading) return null;
  if (handle) {
    return (
      <section className="rounded-md bg-surface p-lg shadow-sm">
        <p className="text-xs text-muted">{t("yourHandle")}</p>
        <p className="text-lg font-bold text-primary" dir="ltr">@{handle}</p>
      </section>
    );
  }

  const v = value.trim().toLowerCase();
  async function claim() {
    setBusy(true);
    setError(false);
    try {
      await writeContractAsync({ address: addresses.handleRegistry, abi: handleRegistryAbi, functionName: "claim", args: [v] });
      await refetch();
    } catch {
      setError(true);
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
      {error && <p className="text-xs text-danger">{t("handleFailed")}</p>}
      <button
        type="button"
        onClick={claim}
        disabled={!isValidHandle(v) || busy}
        className="rounded-pill bg-primary py-sm text-sm font-bold text-primary-foreground disabled:opacity-50"
      >
        {busy ? "…" : t("claimHandle")}
      </button>
    </section>
  );
}
