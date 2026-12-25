"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, useSignTypedData } from "wagmi";
import { buildJoinRequestTypedData, getChainId, getProtocolGuard } from "@dovizir/sdk";
import { QrCode } from "@/components/notes/qr-code";
import { getJoinedSarraf } from "@/lib/embedded/account";
import { joinRequest } from "@/lib/indexer";
import { formatCode, rememberMe, useMe, usePayToken } from "@/lib/directory";

/** Shown while MemberRegistry.isMember(me) is false. The parent polls and swaps in the home. */
export function V1cAwaitingApproval() {
  const t = useTranslations("v1c");
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const sarraf = getJoinedSarraf();
  const me = useMe();
  const [name, setName] = useState("");
  const [status, setStatus] = useState<"idle" | "busy" | "sent" | "error">("idle");
  // A short-lived code the desk can scan instead of the address.
  const [asked, setAsked] = useState(false);
  const token = usePayToken(asked);

  async function send() {
    if (!address || !sarraf || !name.trim()) return;
    setStatus("busy");
    try {
      const message = { account: address, sarraf, name: name.trim(), issuedAt: BigInt(Math.floor(Date.now() / 1000)) };
      const signature = await signTypedDataAsync({ ...buildJoinRequestTypedData(message, getChainId(), getProtocolGuard()), message: { ...message } });
      const res = await joinRequest({ request: { ...message, issuedAt: message.issuedAt.toString() }, signature });
      if (res.code) rememberMe(address, { handle: me.handle, code: res.code });
      setStatus("sent");
    } catch {
      setStatus("error");
    }
  }

  return (
    <div className="flex flex-col gap-xl">
      <header>
        <h1 className="font-heading text-2xl font-extrabold text-primary">{t("awaitTitle")}</h1>
        <p className="mt-xs text-sm text-muted">{t("awaitSubtitle")}</p>
      </header>

      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
        {!sarraf && <p className="rounded-md bg-surface-alt p-md text-sm text-muted">{t("awaitNoSarraf")}</p>}
        <label htmlFor="v1c-name" className="text-sm font-medium text-muted">{t("yourName")}</label>
        <input
          id="v1c-name"
          maxLength={64}
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none focus:border-focus"
        />
        <button
          type="button"
          onClick={send}
          disabled={!sarraf || !name.trim() || status === "busy" || status === "sent"}
          className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
        >
          {status === "busy" ? "…" : t("sendRequest")}
        </button>
        {status === "sent" && <p className="rounded-md bg-success/10 p-md text-sm text-success">{t("requestSent")}</p>}
        {status === "error" && <p className="text-sm text-danger">{t("requestFailed")}</p>}
        {me.code && (
          <p className="text-center text-sm text-foreground">
            <span className="block text-xs text-muted">{t("yourCheckCode")}</span>
            <span dir="ltr" data-testid="my-check-code" className="font-mono text-2xl font-bold tracking-widest">{formatCode(me.code)}</span>
          </p>
        )}
      </section>

      {address && (
        <section className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card">
          <p className="text-sm text-muted">{t("awaitQrHint")}</p>
          {token.data ? (
            <div data-testid="await-qr"><QrCode value={token.data.token} size={200} /></div>
          ) : (
            <button
              type="button"
              onClick={() => (asked ? void token.refetch() : setAsked(true))}
              className="rounded-pill border border-primary px-xl py-sm text-sm font-medium text-primary"
            >
              {t("showCode")}
            </button>
          )}
          {token.isError && <p className="text-sm text-danger">{t("lookup_unavailable")}</p>}
        </section>
      )}
    </div>
  );
}
