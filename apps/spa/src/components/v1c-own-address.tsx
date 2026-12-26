"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { QrCode } from "@/components/notes/qr-code";

/**
 * THE one place a member can see their own account address (privacy rule):
 * closed by default, on the Security page only. It is needed to move an account
 * to another phone ("add a device", or after the sarraf recovers it): the new
 * phone is not signed in yet, so nothing can look the account up for it, and
 * recovery must not depend on our server being up. Never needed to get paid.
 */
export function V1cOwnAddress() {
  const t = useTranslations("v1c");
  const { address } = useAccount();
  const [open, setOpen] = useState(false);
  if (!address) return null;
  return (
    <details
      data-testid="own-address"
      className="rounded-lg bg-surface p-xl shadow-card"
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer text-sm font-medium text-muted">{t("advancedTitle")}</summary>
      {open && (
        <div className="mt-md flex flex-col items-center gap-md text-center">
          <p className="text-sm text-muted">{t("advancedBody")}</p>
          <QrCode value={address} size={200} />
          <p dir="ltr" data-testid="own-address-value" className="break-all font-mono text-xs text-foreground">{address}</p>
          <button
            type="button"
            onClick={() => navigator.clipboard?.writeText(address)}
            className="rounded-pill border border-primary px-xl py-sm text-sm font-medium text-primary"
          >
            {t("advancedCopy")}
          </button>
        </div>
      )}
    </details>
  );
}
