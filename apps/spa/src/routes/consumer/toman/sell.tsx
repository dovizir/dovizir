/**
 * /sell-toman: the customer sells hawala for toman at a representative (flow 1).
 * Amount (starts at the most they can sell), card, scan the representative's
 * printed QR (or paste its link), see who and at what rate, send the request;
 * then the sale itself (?sale=<id>).
 */
"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAccount } from "wagmi";
import { formatIou, parseIou } from "@dovizir/sdk";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { V1cScanner } from "@/components/v1c-scanner";
import { CustomerSale } from "@/components/toman/customer-sale";
import { Toman, Usdt, useTomanErrorText } from "@/components/toman/ui";
import { useIouBalance } from "@/lib/hooks";
import { repCodeFrom, tomanCall, tomanFor, useRepIfSignedIn, useSale, useSales, useSaleTerms, OPEN_SALE, TomanError, type SaleMethod, type SaleView } from "@/lib/toman/api";
import { bankOfCard, cardTitle, groupCard, useBankName, useSavedCards } from "@/lib/toman/cards";

function SaleList({ sales }: { sales: SaleView[] }) {
  const t = useTranslations("toman.sell");
  const ts = useTranslations("toman.state");
  const locale = useLocale();
  const mine = sales.filter((s) => s.role === "customer");
  if (!mine.length) return null;
  return (
    <Card title={t("mySales")}>
      <ul className="divide-y divide-border">
        {mine.map((s) => (
          <li key={s.id}>
            <Link to={`/sell-toman?sale=${encodeURIComponent(s.id)}`} className="flex flex-wrap items-center justify-between gap-sm py-md">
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

function SaleById({ id }: { id: string }) {
  const t = useTranslations("toman.sell");
  const q = useSale(id);
  if (q.isError) return <Msg tone="danger">{t("noSuchSale")}</Msg>;
  if (!q.data) return <p className="text-sm text-muted">…</p>;
  return <CustomerSale key={q.data.id} sale={q.data} />;
}

export default function SellTomanPage() {
  const t = useTranslations("toman.sell");
  const tn = useTranslations("toman.name");
  const errorText = useTomanErrorText();
  const bankName = useBankName();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const { address } = useAccount();
  const saleId = params.get("sale");
  const code = params.get("rep");
  const { cards } = useSavedCards(address);
  const { byTranche } = useIouBalance();
  const sales = useSales(saleId ? false : 10_000);
  const rep = useRepIfSignedIn();

  const [method, setMethod] = useState<SaleMethod>("card");
  const usable = useMemo(() => (cards ?? []).filter((c) => (method === "card" ? !!c.card : !!c.sheba)), [cards, method]);
  const [cardId, setCardId] = useState("");
  const card = usable.find((c) => c.id === cardId) ?? usable[0];
  const terms = useSaleTerms(code, method);
  const [amount, setAmount] = useState("");
  const [edited, setEdited] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [pasted, setPasted] = useState("");
  const [badCode, setBadCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [most, setMost] = useState<string | null>(null);

  // One tranche funds the escrow: the most is never more than the largest one.
  const holding = byTranche.reduce((m, x) => (x.balance > m ? x.balance : m), 0n);
  const maxUsdt = terms.data ? (BigInt(terms.data.maxUsdt) < holding ? BigInt(terms.data.maxUsdt) : holding) : 0n;
  // The amount starts at the most, and follows it when the sarraf (and so the rate and limit) changes.
  useEffect(() => {
    if (!terms.data) return;
    let cur = 0n;
    try {
      cur = amount ? parseIou(amount) : 0n;
    } catch {
      cur = 0n;
    }
    if (!edited || cur > maxUsdt) setAmount(maxUsdt > 0n ? formatIou(maxUsdt, 6) : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terms.data?.maxUsdt, terms.data?.rate, holding]);

  let value = 0n;
  try {
    value = amount ? parseIou(amount) : 0n;
  } catch {
    value = 0n;
  }
  const toman = tomanFor(value, terms.data?.rate ?? null);
  const over = value > maxUsdt;
  const named = !!terms.data?.name.checked && !terms.data.name.sarrafNotCertified;
  const ready =
    !busy && !!code && !!terms.data?.representative?.open && !!terms.data.rate && named && !!card && value > 0n && !over && terms.data.methods.includes(method);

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

  async function request() {
    if (!card || !code) return;
    setBusy(true);
    setError("");
    setMost(null);
    try {
      const r = await tomanCall<{ sale: SaleView }>("/toman/sales", {
        rep: code,
        usdt: value.toString(),
        method,
        card: { ...(method === "card" ? { card: card.card } : { sheba: card.sheba }), holder: card.holder },
      });
      nav(`/sell-toman?sale=${encodeURIComponent(r.sale.id)}`);
    } catch (e) {
      setError(errorText(e));
      if (e instanceof TomanError && typeof e.body.mostUsdt === "string") setMost(e.body.mostUsdt);
    } finally {
      setBusy(false);
    }
  }

  if (saleId)
    return (
      <div className="flex flex-col gap-lg">
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <SaleById id={saleId} />
        <Link to="/sell-toman" className={`${btn2Cls} text-center`}>
          {t("another")}
        </Link>
      </div>
    );

  const open = (sales.data?.sales ?? []).filter((s) => s.role === "customer" && OPEN_SALE.includes(s.state));
  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
      {rep.data ? (
        <Link to="/representative" className={`${btn2Cls} text-center`} data-testid="sell-rep-link">
          {t("repSection")}
        </Link>
      ) : null}
      {open.length ? (
        <Msg>
          {t("openSale")}{" "}
          <Link className="font-semibold text-primary underline" to={`/sell-toman?sale=${encodeURIComponent(open[0]!.id)}`}>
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
          <Field label={t("method")}>
            <select data-testid="sell-method" className={inputCls} value={method} onChange={(e) => setMethod(e.target.value as SaleMethod)}>
              <option value="card">{t("methods.card")}</option>
              <option value="pol">{t("methods.pol")}</option>
            </select>
          </Field>
          <Field label={t("card")}>
            {usable.length ? (
              <select data-testid="sell-card" className={inputCls} value={card?.id ?? ""} onChange={(e) => setCardId(e.target.value)}>
                {usable.map((c) => (
                  <option key={c.id} value={c.id}>
                    {[cardTitle(c), method === "card" ? [bankName(bankOfCard(c.card!)), c.card!.slice(-4)].filter(Boolean).join(" ") : `${c.sheba!.slice(0, 4)}…${c.sheba!.slice(-4)}`].join(" · ")}
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-sm text-muted">{method === "card" ? t("noCard") : t("noSheba")}</p>
            )}
          </Field>
          {card && method === "card" ? (
            <p className="text-xs text-muted">
              <bdi dir="ltr" className="font-mono">{groupCard(card.card!)}</bdi> · <bdi dir="auto">{card.holder}</bdi>
            </p>
          ) : null}
          <Link to="/my-cards" className="text-sm font-medium text-primary underline">
            {t("manageCards")}
          </Link>
        </div>
      </Card>

      <Card title={t("repTitle")} hint={t("repHint")}>
        <div className="flex flex-col gap-md">
          {scanning ? (
            <V1cScanner onResult={applyCode} onClose={() => setScanning(false)} />
          ) : (
            <button type="button" className={btnCls} data-testid="sell-scan" onClick={() => setScanning(true)}>
              {t("scan")}
            </button>
          )}
          <div className="flex gap-sm">
            <input
              dir="ltr"
              className={inputCls}
              data-testid="sell-code"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={t("pastePlaceholder")}
              aria-label={t("pastePlaceholder")}
            />
            <button type="button" className={btn2Cls} data-testid="sell-code-go" disabled={!pasted.trim()} onClick={() => applyCode(pasted)}>
              {t("go")}
            </button>
          </div>
          {badCode ? <p className="text-xs text-danger">{t("badCode")}</p> : null}
          {code && terms.isError ? <Msg tone="danger">{errorText(terms.error)}</Msg> : null}
        </div>
      </Card>

      {terms.data ? (
        <Card title={code ? t("termsHere") : t("termsOwn")}>
          <div className="flex flex-col gap-sm text-sm" data-testid="sell-terms" data-rep-handle={terms.data.representative?.handle ?? ""}>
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
            {code ? (
              <Link to={`/buy-toman?rep=${encodeURIComponent(code)}`} className="text-sm font-medium text-primary underline" data-testid="sell-to-buy">
                {t("buyHere")}
              </Link>
            ) : null}
            {terms.data.representative && !terms.data.representative.open ? <Msg tone="danger">{t("repClosed")}</Msg> : null}
            {!terms.data.methods.includes(method) ? <Msg tone="danger">{t("methodNotHere")}</Msg> : null}
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("rate")}</span>
              {terms.data.rate ? <Toman value={terms.data.rate} /> : <span className="text-danger">{t("noRate")}</span>}
            </p>
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("most")}</span>
              <Usdt value={maxUsdt} />
            </p>
            <p className="text-xs text-muted">
              {t("mostWhy")} <Toman value={terms.data.methodLimitToman} />
            </p>
          </div>
        </Card>
      ) : null}

      <Card>
        <div className="flex flex-col gap-md">
          <Field label={t("amount")}>
            <input
              inputMode="decimal"
              dir="ltr"
              data-testid="sell-amount"
              className={inputCls}
              value={amount}
              onChange={(e) => {
                if (/^\d*\.?\d{0,6}$/.test(e.target.value)) {
                  setAmount(e.target.value);
                  setEdited(true);
                }
              }}
            />
          </Field>
          {over ? <p className="text-xs text-danger">{t("overMost")}</p> : null}
          <p className="flex flex-wrap justify-between gap-sm text-sm">
            <span className="text-muted">{t("youGet")}</span>
            <span className="font-bold text-foreground">
              <Toman value={toman} testId="sell-toman" />
            </span>
          </p>
          <button type="button" className={btnCls} data-testid="sell-request" disabled={!ready} onClick={request}>
            {t("request")}
          </button>
          {error ? <Msg tone="danger">{error}</Msg> : null}
          {most !== null ? (
            <p className="text-sm text-muted">
              {t("mostHere")} <Usdt value={most} />
            </p>
          ) : null}
        </div>
      </Card>

      <SaleList sales={sales.data?.sales ?? []} />
    </div>
  );
}
