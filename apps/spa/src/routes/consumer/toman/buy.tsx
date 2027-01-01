/**
 * /buy-toman: the customer buys hawala with toman at a representative (flow 2).
 * Way of paying (کارتخوان, transfer, cash), amount, then either scan the
 * shop's QR and send the request, or show my own code for the representative
 * to scan; then the purchase itself (?p=<id>).
 */
"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { formatIou, parseIou } from "@dovizir/sdk";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { V1cScanner } from "@/components/v1c-scanner";
import { CustomerPurchase } from "@/components/toman/customer-purchase";
import { Toman, Usdt, useTomanErrorText } from "@/components/toman/ui";
import {
  OPEN_PURCHASE,
  repCodeFrom,
  tomanCall,
  tomanToPayFor,
  usePurchase,
  usePurchases,
  usePurchaseTerms,
  TomanError,
  type PurchaseView,
  type PurchaseWay,
  type TransferBy,
} from "@/lib/toman/api";

const WAYS: PurchaseWay[] = ["pos", "transfer", "cash"];

function PurchaseList({ purchases }: { purchases: PurchaseView[] }) {
  const t = useTranslations("toman.buy");
  const ts = useTranslations("toman.pstate");
  const locale = useLocale();
  const mine = purchases.filter((s) => s.role === "customer");
  if (!mine.length) return null;
  return (
    <Card title={t("mine")}>
      <ul className="divide-y divide-border">
        {mine.map((s) => (
          <li key={s.id}>
            <Link to={`/buy-toman?p=${encodeURIComponent(s.id)}`} className="flex flex-wrap items-center justify-between gap-sm py-md">
              <span className="min-w-0 text-sm">
                <span className="block font-medium text-foreground">
                  <Usdt value={s.usdt} /> · <Toman value={s.toman} />
                </span>
                <span className="block text-xs text-muted">{new Date(s.createdAt * 1000).toLocaleString(locale)}</span>
              </span>
              <span className="rounded-full bg-surface-alt px-sm py-xs text-xs text-foreground">{ts(s.state)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function PurchaseById({ id }: { id: string }) {
  const t = useTranslations("toman.buy");
  const q = usePurchase(id);
  if (q.isError) return <Msg tone="danger">{t("noSuch")}</Msg>;
  if (!q.data) return <p className="text-sm text-muted">…</p>;
  return <CustomerPurchase p={q.data} />;
}

export default function BuyTomanPage() {
  const t = useTranslations("toman.buy");
  const tw = useTranslations("toman.buy.ways");
  const tn = useTranslations("toman.name");
  const errorText = useTomanErrorText();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const id = params.get("p");
  const code = params.get("rep");
  const purchases = usePurchases(id ? false : 10_000);

  const [way, setWay] = useState<PurchaseWay>("cash");
  const [by, setBy] = useState<TransferBy>("card");
  const terms = usePurchaseTerms(code, way, by);
  const [amount, setAmount] = useState("");
  const [scanning, setScanning] = useState(false);
  const [pasted, setPasted] = useState("");
  const [badCode, setBadCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [most, setMost] = useState<string | null>(null);

  // A way this representative does not take falls back to one it does.
  useEffect(() => {
    if (terms.data && !terms.data.ways.includes(way) && terms.data.ways[0]) setWay(terms.data.ways[0]);
  }, [terms.data, way]);

  let value = 0n;
  try {
    value = amount ? parseIou(amount) : 0n;
  } catch {
    value = 0n;
  }
  const maxUsdt = terms.data ? BigInt(terms.data.maxUsdt) : 0n;
  const toman = tomanToPayFor(value, terms.data?.rate ?? null);
  const over = !!terms.data && value > maxUsdt;
  const named = !!terms.data?.name.checked && !terms.data.name.sarrafNotCertified;
  const base = !busy && !!terms.data?.rate && named && value > 0n && terms.data.ways.includes(way);
  const canRequest = base && !!code && !!terms.data?.representative?.open && !over;
  // Without a representative, the limits are checked when one scans the code.
  const canShowCode = base && !code && value <= BigInt(terms.data?.perDealUsdt ?? "0") && value <= BigInt(terms.data?.left7dUsdt ?? "0");

  function applyCode(text: string) {
    const c = repCodeFrom(text);
    setScanning(false);
    setBadCode(!c);
    if (c) {
      const next = new URLSearchParams(params);
      next.set("rep", c);
      setParams(next, { replace: true });
    }
  }

  async function request(withRep: boolean) {
    setBusy(true);
    setError("");
    setMost(null);
    try {
      const r = await tomanCall<{ purchase: PurchaseView }>("/toman/purchases", {
        ...(withRep && code ? { rep: code } : {}),
        usdt: value.toString(),
        way,
        ...(way === "transfer" ? { transferBy: by } : {}),
      });
      nav(`/buy-toman?p=${encodeURIComponent(r.purchase.id)}`);
    } catch (e) {
      setError(errorText(e));
      if (e instanceof TomanError && typeof e.body.mostUsdt === "string") setMost(e.body.mostUsdt);
    } finally {
      setBusy(false);
    }
  }

  if (id)
    return (
      <div className="flex flex-col gap-lg">
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <PurchaseById id={id} />
        <Link to="/buy-toman" className={`${btn2Cls} text-center`}>
          {t("another")}
        </Link>
      </div>
    );

  const open = (purchases.data?.purchases ?? []).filter((s) => s.role === "customer" && OPEN_PURCHASE.includes(s.state));
  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
      {open.length ? (
        <Msg>
          {t("openOne")}{" "}
          <Link className="font-semibold text-primary underline" to={`/buy-toman?p=${encodeURIComponent(open[0]!.id)}`}>
            {t("openIt")}
          </Link>
        </Msg>
      ) : null}
      {terms.data && !named ? (
        <Msg tone="danger">
          {terms.data.name.sarrafNotCertified ? tn("notCertified") : terms.data.name.void ? t("nameVoid") : t("nameFirst")}{" "}
          <Link className="font-semibold underline" to="/my-name">
            {t("myName")}
          </Link>
        </Msg>
      ) : null}

      <Card>
        <div className="flex flex-col gap-md">
          <Field label={t("way")}>
            <div className="grid grid-cols-3 gap-sm" role="radiogroup" aria-label={t("way")}>
              {WAYS.map((w) => {
                const offered = !terms.data || terms.data.ways.includes(w);
                return (
                  <button
                    key={w}
                    type="button"
                    role="radio"
                    aria-checked={way === w}
                    data-testid={`buy-way-${w}`}
                    disabled={!offered}
                    className={way === w ? btnCls : btn2Cls}
                    onClick={() => setWay(w)}
                  >
                    {tw(w)}
                  </button>
                );
              })}
            </div>
          </Field>
          {way === "transfer" ? (
            <Field label={t("transferBy")}>
              <select data-testid="buy-transfer-by" className={inputCls} value={by} onChange={(e) => setBy(e.target.value as TransferBy)}>
                <option value="card">{tw("card")}</option>
                <option value="pol">{tw("pol")}</option>
              </select>
            </Field>
          ) : null}
          <p className="text-xs text-muted">{t(`wayHint.${way}`)}</p>
        </div>
      </Card>

      <Card title={t("repTitle")} hint={t("repHint")}>
        <div className="flex flex-col gap-md">
          {scanning ? (
            <V1cScanner onResult={applyCode} onClose={() => setScanning(false)} />
          ) : (
            <button type="button" className={btn2Cls} data-testid="buy-scan" onClick={() => setScanning(true)}>
              {t("scan")}
            </button>
          )}
          <div className="flex gap-sm">
            <input
              dir="ltr"
              className={inputCls}
              data-testid="buy-code"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={t("pastePlaceholder")}
              aria-label={t("pastePlaceholder")}
            />
            <button type="button" className={btn2Cls} data-testid="buy-code-go" disabled={!pasted.trim()} onClick={() => applyCode(pasted)}>
              {t("go")}
            </button>
          </div>
          {badCode ? <p className="text-xs text-danger">{t("badCode")}</p> : null}
          {code && terms.isError ? <Msg tone="danger">{errorText(terms.error)}</Msg> : null}
        </div>
      </Card>

      {terms.data ? (
        <Card title={code ? t("termsHere") : t("termsOwn")}>
          <div className="flex flex-col gap-sm text-sm" data-testid="buy-terms" data-rep-handle={terms.data.representative?.handle ?? ""}>
            {terms.data.representative ? (
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("representative")}</span>
                <span className="font-semibold text-foreground">
                  {terms.data.representative.handle ? <bdi dir="ltr">@{terms.data.representative.handle}</bdi> : t(`kind.${terms.data.representative.kind}`)}
                </span>
              </p>
            ) : null}
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("sarraf")}</span>
              <span className="font-semibold text-foreground" dir="auto">
                {terms.data.sarraf.name ?? (terms.data.sarraf.handle ? `@${terms.data.sarraf.handle}` : "—")}
              </span>
            </p>
            {code && !terms.data.ownSarraf ? <Msg>{t("otherSarraf")}</Msg> : null}
            {code ? <p className="text-xs text-muted">{t("checkSticker")}</p> : null}
            {terms.data.representative && !terms.data.representative.open ? <Msg tone="danger">{t("repClosed")}</Msg> : null}
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("rate")}</span>
              {terms.data.rate ? <Toman value={terms.data.rate} /> : <span className="text-danger">{t("noRate")}</span>}
            </p>
            {code ? (
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("most")}</span>
                <Usdt value={maxUsdt} />
              </p>
            ) : null}
            {code ? <p className="text-xs text-muted">{t("mostWhy")}</p> : null}
          </div>
        </Card>
      ) : null}

      <Card>
        <div className="flex flex-col gap-md">
          <Field label={t("amount")}>
            <input
              inputMode="decimal"
              dir="ltr"
              data-testid="buy-amount"
              className={inputCls}
              value={amount}
              placeholder={maxUsdt > 0n && code ? formatIou(maxUsdt, 6) : ""}
              onChange={(e) => {
                if (/^\d*\.?\d{0,6}$/.test(e.target.value)) setAmount(e.target.value);
              }}
            />
          </Field>
          {over && code ? <p className="text-xs text-danger">{t("overMost")}</p> : null}
          <p className="flex flex-wrap justify-between gap-sm text-sm">
            <span className="text-muted">{t("youPay")}</span>
            <span className="font-bold text-foreground">
              <Toman value={toman} testId="buy-toman" />
            </span>
          </p>
          {code ? (
            <button type="button" className={btnCls} data-testid="buy-request" disabled={!canRequest} onClick={() => request(true)}>
              {t("request")}
            </button>
          ) : (
            <>
              <button type="button" className={btnCls} data-testid="buy-show-code" disabled={!canShowCode} onClick={() => request(false)}>
                {t("showMyCode")}
              </button>
              <p className="text-xs text-muted">{t("showMyCodeHint")}</p>
            </>
          )}
          {error ? <Msg tone="danger">{error}</Msg> : null}
          {most !== null ? (
            <p className="text-sm text-muted">
              {t("mostHere")} <Usdt value={most} />
            </p>
          ) : null}
        </div>
      </Card>

      <PurchaseList purchases={purchases.data?.purchases ?? []} />
    </div>
  );
}
