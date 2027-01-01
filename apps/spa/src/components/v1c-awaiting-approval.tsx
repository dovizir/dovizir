"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useSignTypedData } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { JOIN_CONSENT_MAX_SECONDS, buildJoinConsentTypedData, buildJoinRequestTypedData, getChainId, getProtocolGuard } from "@dovizir/sdk";
import { QrCode } from "@/components/notes/qr-code";
import { getJoinedSarraf } from "@/lib/embedded/account";
import { joinRequest } from "@/lib/indexer";
import { CheckCode } from "@/components/check-code";
import { usePayToken } from "@/lib/directory";
import { memberAbi, registryAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";

/** Shown while MemberRegistry.isMember(me) is false. The parent polls and swaps in the home. */
export function V1cAwaitingApproval() {
  const t = useTranslations("v1c");
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const sarraf = getJoinedSarraf();
  const tn = useTranslations("newSarraf");
  const pc = usePublicClient();
  const a = useV1();
  // A sarraf without a live certification can add this account only with its
  // signed consent, so the phone asks a second time.
  const live = useQuery({
    queryKey: ["sarraf-live", sarraf],
    enabled: !!sarraf && !!pc,
    queryFn: () => pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isLive", args: [sarraf!] }),
  }).data;
  const [name, setName] = useState("");
  const [status, setStatus] = useState<"idle" | "busy" | "sent" | "error">("idle");
  // A short-lived code the desk can scan instead of the address.
  const [asked, setAsked] = useState(false);
  const token = usePayToken(asked);

  /** Lets this one sarraf add this account, until the deadline, once. */
  async function signConsent(account: `0x${string}`, to: `0x${string}`) {
    const [nonce, block] = await Promise.all([
      pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "consentNonceOf", args: [account] }),
      pc!.getBlock(),
    ]);
    // An hour short of the longest the registry takes, so a slow clock does not matter.
    const deadline = block.timestamp + BigInt(JOIN_CONSENT_MAX_SECONDS - 3600);
    const message = { account, sarraf: to, nonce, deadline };
    const signature = await signTypedDataAsync({ ...buildJoinConsentTypedData(message, getChainId(), a.memberRegistry), message: { ...message } });
    return { deadline: deadline.toString(), signature };
  }

  async function send() {
    if (!address || !sarraf || !name.trim()) return;
    setStatus("busy");
    try {
      const message = { account: address, sarraf, name: name.trim(), issuedAt: BigInt(Math.floor(Date.now() / 1000)) };
      const signature = await signTypedDataAsync({ ...buildJoinRequestTypedData(message, getChainId(), getProtocolGuard()), message: { ...message } });
      const isLive = await pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isLive", args: [sarraf] });
      const consent = isLive ? undefined : await signConsent(address, sarraf);
      await joinRequest({ request: { ...message, issuedAt: message.issuedAt.toString() }, signature, ...(consent ? { consent } : {}) });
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
        <p className="text-xs text-muted" data-testid="await-privacy">{t("awaitPrivacy")}</p>
        {live === false && <p className="text-xs text-muted" data-testid="sign-twice">{tn("signTwice")}</p>}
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
        {address && (
          <p className="text-center text-sm text-foreground">
            <span className="block text-xs text-muted">{t("yourCheckCode")}</span>
            <CheckCode address={address} testid="my-check-code" />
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
