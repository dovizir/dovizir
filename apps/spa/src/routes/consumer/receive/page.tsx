"use client";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { QrCode } from "@/components/notes/qr-code";
import { AmountField } from "@/components/amount-field";
import { indexer } from "@/lib/indexer";
import { getJoinedSarraf } from "@/lib/embedded/account";
import { useMySarraf } from "@/lib/v1c/hooks";
import { CheckCode, CodeDigits } from "@/components/check-code";
import { useMe, usePayToken } from "@/lib/directory";
import { buildPayLink } from "@/lib/v1c/pay-link";

/** Shown to people, so "%40shop" reads "@shop" (the QR and the copy keep the encoded link). */
function safeDecode(u: string): string {
  try { return decodeURI(u).replace(/%40/gi, "@"); } catch { return u; }
}

type Mode = "link" | "invoice" | "sticker";

export default function ReceivePage() {
  const t = useTranslations("v1c");
  const tG = useTranslations("v1g1");
  const { address } = useAccount();
  const me = useMe();
  const handle = me.handle;
  const mySarraf = useMySarraf();
  const sarraf = mySarraf ?? getJoinedSarraf();
  const profile = useQuery({
    queryKey: ["sarraf-profile", sarraf],
    queryFn: () => indexer.sarrafProfile(sarraf as string),
    enabled: !!sarraf,
    staleTime: 5 * 60_000,
  }).data?.profile;
  const [mode, setMode] = useState<Mode>("link");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");

  // Without a handle the code carries a short-lived token, never the address.
  const [asked, setAsked] = useState(false);
  const token = usePayToken(asked && me.known && !handle);
  if (!address) return <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("noAccount")}</p>;
  const to = handle ? `@${handle}` : (token.data?.token ?? "");
  const show = async () => {
    setAsked(true);
    await me.show().catch(() => undefined); // declined or offline: the button stays
  };
  // The code payers are shown for this account. It is remembered on the phone
  // after the first time; a sarraf's is worked out here (null).
  const checkCode =
    me.code === undefined ? null : (
      <p className="text-sm text-foreground">
        <span className="block text-xs text-muted">{t("yourCheckCode")}</span>
        {me.code ? <CodeDigits code={me.code} testid="my-check-code" /> : <CheckCode address={address} testid="my-check-code" />}
      </p>
    );
  const askCode =
    me.code === undefined ? (
      <button type="button" onClick={show} className="rounded-pill border border-primary px-xl py-sm text-sm font-medium text-primary">
        {t("showCheckCode")}
      </button>
    ) : null;
  const needCode = (
    <section className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card" data-testid="receive-locked">
      {checkCode}
      <p className="text-sm text-muted">{t("showCodeHint")}</p>
      {(me.error || token.isError) && <p className="text-sm text-danger">{t("lookup_unavailable")}</p>}
      <button type="button" onClick={show} className="rounded-pill bg-primary px-xl py-md text-sm font-bold text-primary-foreground">
        {t("showCode")}
      </button>
    </section>
  );
  const link =
    mode === "invoice" ? buildPayLink({ to, amount, memo: memo.trim() }) : buildPayLink({ to });

  return (
    <div className="flex flex-col gap-xl">
      <style>{`@media print{body *{visibility:hidden}.v1c-sticker,.v1c-sticker *{visibility:visible}.v1c-sticker{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;background:#fff;color:#000}}`}</style>
      <h1 className="text-xl font-medium text-foreground">{t("receiveTitle")}</h1>
      <div className="grid grid-cols-3 gap-sm">
        {(["link", "invoice", "sticker"] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={`rounded-pill px-md py-sm text-sm font-medium ${mode === m ? "bg-primary text-primary-foreground" : "bg-surface text-foreground shadow-sm"}`}
          >
            {t(`mode_${m}`)}
          </button>
        ))}
      </div>

      {mode === "invoice" && (
        <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
          <AmountField value={amount} onChange={setAmount} id="v1c-inv-amount" />
          <input
            value={memo}
            maxLength={120}
            onChange={(e) => setMemo(e.target.value)}
            placeholder={t("memoOptional")}
            className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none focus:border-focus"
          />
        </section>
      )}

      {!to && !(mode === "sticker" && me.known && !handle) ? (
        needCode
      ) : mode === "sticker" && !handle ? (
        // A printed shop sticker outlives any address change and is read by
        // people: it must carry a handle, never a raw 0x address.
        <section
          data-testid="sticker-needs-handle"
          className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card"
        >
          <p className="text-sm text-muted">{tG("stickerNeedsHandle")}</p>
          <Link
            href="/"
            className="rounded-pill bg-primary px-xl py-md text-sm font-bold text-primary-foreground"
          >
            {tG("claimHandleFirst")}
          </Link>
        </section>
      ) : mode === "sticker" ? (
        <section className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card">
          <div className="v1c-sticker flex flex-col items-center gap-md">
            <QrCode value={link} size={320} />
            {handle && <p className="text-3xl font-extrabold" dir="ltr">@{handle}</p>}
            {profile?.name && <p className="text-lg">{profile.name}</p>}
          </div>
          <button type="button" onClick={() => window.print()} className="rounded-pill bg-primary px-xl py-md text-sm font-bold text-primary-foreground">
            {t("print")}
          </button>
        </section>
      ) : (
        <section className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card">
          {handle && <p className="text-lg font-bold text-primary" dir="ltr">@{handle}</p>}
          <QrCode value={link} size={240} />
          {checkCode}
          {askCode}
          <p className="break-all text-xs text-muted" dir="ltr">{safeDecode(link)}</p>
          <button type="button" onClick={() => navigator.clipboard?.writeText(link)} className="rounded-pill border border-primary px-xl py-sm text-sm font-medium text-primary">
            {t("copyLink")}
          </button>
        </section>
      )}
    </div>
  );
}
