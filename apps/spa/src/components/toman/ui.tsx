"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { FiatAmount } from "@/components/fiat-amount";
import { Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { tomanToStored } from "@/lib/fiat-amount";
import { TomanError, tomanImage } from "@/lib/toman/api";

/** A whole-toman figure from the toman API, with its unit. */
export function Toman({ value, testId }: { value: string | bigint; testId?: string }) {
  return (
    <span data-testid={testId} data-toman={String(value)}>
      <FiatAmount value={tomanToStored(value)} fiat="IRR" />
    </span>
  );
}

/** USDT base units, as the app writes them everywhere. */
export function Usdt({ value }: { value: string | bigint }) {
  return <bdi dir="ltr">{formatIou(BigInt(value))} USDT</bdi>;
}

export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** "4:59" until `until` (unix seconds); "0:00" once past. */
export function Countdown({ until, testId }: { until: number; testId?: string }) {
  const now = useNow();
  const locale = useLocale();
  const left = Math.max(0, until - now);
  const nf = new Intl.NumberFormat([locale, "en-US"], { minimumIntegerDigits: 2 });
  const mf = new Intl.NumberFormat([locale, "en-US"]);
  return (
    <bdi dir="ltr" data-testid={testId} className="font-mono font-semibold">
      {mf.format(Math.floor(left / 60))}:{nf.format(left % 60)}
    </bdi>
  );
}

/** A refusal from the toman routes in the person's words (never the raw message). */
export function useTomanErrorText() {
  const t = useTranslations("toman.err");
  return (e: unknown): string => {
    if (e instanceof TomanError) {
      const known = [
        "refused",
        "sarraf-not-certified",
        "name-not-checked",
        "name-void",
        "per-deal",
        "customer-7d",
        "representative-paused",
        "closed",
        "no-rate",
        "method-not-offered",
        "card-invalid",
        "sheba-invalid",
        "no-data-key",
        "evidence-used",
        "no-such-representative",
        // flow 2 and settling
        "float",
        "cannot-receive",
        "no-account",
        "pos-day",
        "transfer-limit",
        "way-not-offered",
        "settle-overdue",
        "too-many",
        "no-such-code",
        "expired",
        "taken",
        "not-linked",
        "too-late",
        "sent-back",
        "no-receipt",
        "name-not-matched",
        "not-a-transfer",
        "above-held",
        "not-a-paying-account",
        "not-a-receiving-account",
        "recorded",
        "no-hawala",
        "confirmed",
        "own",
        "too-small",
        "not-a-member",
        "no-escrow",
        "no-quote",
        "quote-ended",
        "lapsed",
        // large orders
        "sheba-needed",
        "open-order",
        "shortfall",
        "plan",
        "too-many-parts",
        "out-of-step",
        "not-declined",
        "nothing",
        "late",
        // a signed answer
        "relay-limit",
      ];
      if (e.code && known.includes(e.code)) return t(e.code as "refused");
      if (e.status === 401) return t("signIn");
      if (e.status === 429) return t("slowDown");
    }
    return t("generic");
  };
}

/** Hawala that left, with its report to the server missing (use-reported-tx.ts): the one button only reports. */
export function FinishReport({ unreported, busy, onFinish }: { unreported: boolean; busy: boolean; onFinish: () => void }) {
  const t = useTranslations("toman.answer");
  if (!unreported) return null;
  return (
    <div className="flex flex-col gap-sm" data-testid="finish-report">
      <Msg tone="danger">{t("reportLeft")}</Msg>
      <button type="button" className={btnCls} data-testid="finish-report-go" disabled={busy} onClick={onFinish}>
        {t("finishReport")}
      </button>
    </div>
  );
}

export const CODE_LABELS = ["کد پیگیری", "شماره ارجاع", "شماره مرجع", "کد رهگیری"];

function readFile(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

export interface ReceiptValue {
  image: string | null;
  code: string;
  label: string;
}
export const emptyReceipt = (): ReceiptValue => ({ image: null, code: "", label: CODE_LABELS[0]! });
/** What the server takes: the picture and/or the typed number with its label. */
export const receiptBody = (r: ReceiptValue) => ({
  ...(r.image ? { image: r.image } : {}),
  ...(r.code.trim() ? { code: r.code.trim(), codeLabel: r.label } : {}),
});

/** A receipt: a photo (a labelled button, not the browser's own control) and/or its number with the bank's label for it. */
export function ReceiptInput({ value, onChange, testId, hint }: { value: ReceiptValue; onChange: (v: ReceiptValue) => void; testId: string; hint?: string }) {
  const t = useTranslations("toman.rep");
  const [tooBig, setTooBig] = useState(false);
  return (
    <div className="flex flex-col gap-sm">
      <label className={`${btn2Cls} cursor-pointer text-center`}>
        {t("chooseReceipt")}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          data-testid={`${testId}-file`}
          className="sr-only"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            setTooBig(false);
            if (!f) return onChange({ ...value, image: null });
            if (f.size > 3 * 1024 * 1024) return setTooBig(true);
            onChange({ ...value, image: await readFile(f) });
          }}
        />
      </label>
      {tooBig ? <p className="text-xs text-danger">{t("tooBig")}</p> : null}
      {value.image ? <img src={value.image} alt={t("receipt")} className="max-h-48 rounded-md object-contain" /> : null}
      <div className="flex gap-sm">
        <select
          data-testid={`${testId}-label`}
          className={`${inputCls} w-auto`}
          value={value.label}
          onChange={(e) => onChange({ ...value, label: e.target.value })}
          aria-label={t("codeLabel")}
        >
          {CODE_LABELS.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <input
          inputMode="numeric"
          dir="ltr"
          data-testid={`${testId}-code`}
          className={inputCls}
          value={value.code}
          maxLength={40}
          onChange={(e) => onChange({ ...value, code: e.target.value })}
          aria-label={t("code")}
          placeholder={t("code")}
        />
      </div>
      {hint ? <p className="text-xs text-muted">{hint}</p> : null}
    </div>
  );
}

/** A receipt picture behind the read session, as an image. */
export function ReceiptImage({ path, alt }: { path: string | null; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let url: string | null = null;
    void tomanImage(path)
      .then((u) => setSrc((url = u)))
      .catch(() => setSrc(null));
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  return src ? <img src={src} alt={alt} className="max-h-80 w-full rounded-md object-contain" /> : null;
}
