/**
 * /large-toman: a large order with the customer's own sarraf (flows 3 and 4).
 * Sell: the amount and the شبا to be paid into → the sarraf's firm rate and
 * promised finish time → accept by sending the hawala into the escrow → parts
 * paid by several representatives, each with its own receipt; the customer
 * confirms each as it arrives ("4 of 7 parts sent").
 * Buy: the amount and the accounts the customer pays from → the sarraf's firm
 * rate, its hawala in the escrow → the app says which account to pay for each
 * part → a receipt per part → each representative confirms from its bank.
 */
"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAccount } from "wagmi";
import { formatIou, iouTokenAbi, parseIou, tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Field, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { Countdown, FinishReport, Toman, Usdt, useNow, useTomanErrorText } from "@/components/toman/ui";
import { ConfirmPart, PartLine, PayPart, Until, syncOrder, useOrderRun } from "@/components/toman/order-part";
import { BeforeFunding } from "@/components/toman/answer";
import { useAddresses, useIouBalance } from "@/lib/hooks";
import { useTx } from "@/lib/v1d/use-v1d";
import { useReportedTx } from "@/lib/v1d/use-reported-tx";
import { tomanCall, tomanFor, tomanToPayFor, useOrder, useOrders, useOrderTerms, OPEN_ORDER, TomanError, type OrderDirection, type OrderView } from "@/lib/toman/api";
import { cardTitle, useSavedCards } from "@/lib/toman/cards";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

function OrderList({ orders }: { orders: OrderView[] }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const mine = orders.filter((o) => o.role === "customer");
  if (!mine.length) return null;
  return (
    <Card title={t("myOrders")}>
      <ul className="divide-y divide-border">
        {mine.map((o) => (
          <li key={o.id}>
            <Link to={`/large-toman?order=${encodeURIComponent(o.id)}`} className="flex flex-wrap items-center justify-between gap-sm py-md">
              <span className="min-w-0 text-sm">
                <span className="block font-medium text-foreground">
                  {t(`dir.${o.direction}`)} · <Usdt value={o.usdt} />
                </span>
                <span className="block text-xs text-muted">{new Date(o.createdAt * 1000).toLocaleString(locale)}</span>
              </span>
              <span className="rounded-full bg-surface-alt px-sm py-xs text-xs text-foreground">{t(`state.${o.state}`)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** "4 of 7 parts sent, 3 done". A part only silence counted is not done while "not received" still stops it. */
export function OrderProgress({ o }: { o: OrderView }) {
  const t = useTranslations("toman.large");
  if (!o.counts || o.state === "asking" || o.state === "quoted") return null;
  const confirmed = o.counts.confirmed - o.parts.filter((p) => p.silence?.counted).length;
  const pct = o.counts.parts ? Math.round((confirmed * 100) / o.counts.parts) : 0;
  return (
    <div className="flex flex-col gap-xs" data-testid="order-progress" data-sent={o.counts.sent} data-confirmed={confirmed} data-parts={o.counts.parts}>
      <p className="text-sm font-semibold text-foreground">{t("progress", { sent: o.counts.sent, confirmed, parts: o.counts.parts })}</p>
      <div className="h-2 w-full overflow-hidden rounded-full bg-surface-alt">
        <div className="h-full bg-success" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function CustomerOrder({ o }: { o: OrderView }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const { byTranche } = useIouBalance();
  const tx = useTx();
  const now = useNow();
  const { busy, error, run, refresh } = useOrderRun();
  const funding = useReportedTx(`toman.order.${o.id}`, async (hash) => (await syncOrder(o.id, hash), await refresh()));
  const usdt = BigInt(o.usdt);
  const tranche = byTranche.find((x) => x.balance >= usdt);
  const sells = o.direction === "sell";

  async function fund() {
    if (!o.fund || !tranche || !address) return;
    await funding.send({
      address: addresses.iouToken,
      abi: iouTokenAbi,
      functionName: "safeTransferFrom",
      args: [address, o.fund.escrow, tranche.id, BigInt(o.fund.usdt), o.fund.data],
    });
  }
  async function takeBack() {
    if (!o.escrow) return;
    for (const p of o.parts.filter((x) => x.state === "waiting" && !x.outcome)) {
      const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "settle", args: [BigInt(o.escrow.dealId), BigInt(p.idx)] });
      if (!h) return;
    }
    await syncOrder(o.id);
    await refresh();
  }
  const late = o.state === "funded" && o.payBy !== null && now >= o.payBy;
  const unpaid = o.parts.some((p) => p.state === "waiting" && !p.outcome);
  const fmt = (s: number) => new Date(s * 1000).toLocaleString(locale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

  return (
    <Card title={t(`title.${o.direction}`)}>
      <div className="flex flex-col gap-md" data-testid="order" data-state={o.state} data-direction={o.direction}>
        <div className="flex flex-col gap-xs text-sm">
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{sells ? t("youSell") : t("youBuy")}</span>
            <Usdt value={o.usdt} />
          </p>
          {o.toman ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{sells ? t("youGet") : t("youPay")}</span>
              <span className="font-bold text-foreground">
                <Toman value={o.toman} testId="order-toman" />
              </span>
            </p>
          ) : null}
          {o.rate ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("firmRate")}</span>
              <Toman value={o.rate} />
            </p>
          ) : null}
          {o.finishBy ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("finishBy")}</span>
              <span className="font-medium text-foreground" data-testid="order-finish">
                {fmt(o.finishBy)}
              </span>
            </p>
          ) : null}
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("sarraf")}</span>
            <span dir="auto">{o.sarraf.name ?? (o.sarraf.handle ? `@${o.sarraf.handle}` : "—")}</span>
          </p>
          {o.accounts?.length ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{sells ? t("intoAccount") : t("fromAccounts")}</span>
              <span className="text-end" dir="auto">
                {o.accounts.map((a) => `${a.holder} ${a.ends}`).join(" · ")}
              </span>
            </p>
          ) : null}
        </div>

        {o.state === "asking" ? (
          <>
            <Msg>{t("asking")}</Msg>
            <button type="button" className={btn2Cls} data-testid="order-cancel" disabled={busy} onClick={() => run(async () => (await tomanCall(`/toman/orders/${encodeURIComponent(o.id)}/cancel`, {}), await refresh()))}>
              {t("cancel")}
            </button>
          </>
        ) : null}

        {o.state === "quoted" ? (
          <>
            <Msg tone="success">{sells ? t("quotedSell", { n: o.parts.length }) : t("quotedBuy", { n: o.parts.length })}</Msg>
            {o.quoteUntil ? (
              <p className="text-sm text-muted">
                {t("priceFor")} <Countdown until={o.quoteUntil} />
              </p>
            ) : null}
            {sells ? (
              <>
                <p className="text-xs text-muted">{t("escrowNote")}</p>
                <BeforeFunding />
                {!tranche ? <Msg tone="danger">{t("notEnough")}</Msg> : null}
                <button type="button" className={btnCls} data-testid="order-accept" disabled={busy || !tranche || !o.fund || funding.locked || funding.unreported} onClick={() => run(fund)}>
                  {t("acceptPrice")}
                </button>
              </>
            ) : (
              <p className="text-sm text-muted">{t("waitSarrafHawala")}</p>
            )}
            <button type="button" className={btn2Cls} data-testid="order-cancel" disabled={busy} onClick={() => run(async () => (await tomanCall(`/toman/orders/${encodeURIComponent(o.id)}/cancel`, {}), await refresh()))}>
              {t("cancel")}
            </button>
          </>
        ) : null}

        {o.state === "funded" && o.late ? <Msg tone="danger">{t("lateFunded")}</Msg> : null}
        {o.state === "funded" && !o.late ? <Msg>{sells ? t("fundedSell") : t("fundedBuy")}</Msg> : null}
        <OrderProgress o={o} />
        {o.state === "funded" && o.payBy && !late ? (
          <p className="text-sm text-muted">
            {t("allBy")} <Until at={o.payBy} />
          </p>
        ) : null}
        {late && unpaid ? (
          <>
            <Msg tone="danger">{sells ? t("lateSell") : t("lateBuy")}</Msg>
            {sells ? (
              <button type="button" className={btn2Cls} data-testid="order-take-back" disabled={busy || tx.state.status === "pending"} onClick={() => run(takeBack)}>
                {t("takeBack")}
              </button>
            ) : null}
          </>
        ) : null}

        {o.parts.length && o.state !== "asking" ? (
          <ul className="divide-y divide-border">
            {o.parts.map((p) => (
              <PartLine key={p.idx} o={o} p={p}>
                {sells ? <ConfirmPart o={o} p={p} /> : <PayPart o={o} p={p} />}
              </PartLine>
            ))}
          </ul>
        ) : null}

        {o.state === "done" ? <Msg tone="success">{t("done")}</Msg> : null}
        {o.state === "returned" ? <Msg>{t("returned")}</Msg> : null}
        {o.state === "cancelled" ? <Msg>{t("cancelled")}</Msg> : null}
        {o.state === "expired" ? <Msg tone="danger">{t(o.searching || funding.unreported || funding.locked ? "searching" : "expired")}</Msg> : null}
        <FinishReport unreported={funding.unreported} busy={busy} onFinish={() => run(funding.again)} />
        {funding.state.status === "error" || (funding.state.status === "pending" && o.state !== "funded") ? <TxStatus state={funding.state} /> : null}
        {o.state === "declined" ? <Msg tone="danger">{t("declined")}</Msg> : null}
        {tx.state.status === "error" || tx.state.status === "pending" ? <TxStatus state={tx.state} /> : null}
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

function OrderById({ id }: { id: string }) {
  const t = useTranslations("toman.large");
  const q = useOrder(id);
  if (q.isError) return <Msg tone="danger">{t("noSuchOrder")}</Msg>;
  if (!q.data) return <p className="text-sm text-muted">…</p>;
  return <CustomerOrder key={q.data.id} o={q.data} />;
}

export default function LargeTomanPage() {
  const t = useTranslations("toman.large");
  const tn = useTranslations("toman.name");
  const errorText = useTomanErrorText();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const { address } = useAccount();
  const orderId = params.get("order");
  const [direction, setDirection] = useState<OrderDirection>(params.get("buy") !== null ? "buy" : "sell");
  const terms = useOrderTerms(direction);
  const orders = useOrders(orderId ? false : 10_000);
  const { cards } = useSavedCards(address);
  const { byTranche } = useIouBalance();
  const [amount, setAmount] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [most, setMost] = useState<string | null>(null);

  // A sale is paid into a شبا; a purchase is paid from up to two of the customer's own accounts.
  const usable = useMemo(() => (cards ?? []).filter((c) => (direction === "sell" ? !!c.sheba : !!c.sheba || !!c.card)), [cards, direction]);
  useEffect(() => setPicked((p) => p.filter((id) => usable.some((c) => c.id === id)).slice(0, direction === "sell" ? 1 : 2)), [usable, direction]);
  const chosen = (picked.length ? picked : usable[0] ? [usable[0].id] : []).map((id) => usable.find((c) => c.id === id)!).filter(Boolean);

  let value = 0n;
  try {
    value = amount ? parseIou(amount) : 0n;
  } catch {
    value = 0n;
  }
  const holding = byTranche.reduce((m, x) => (x.balance > m ? x.balance : m), 0n);
  const maxUsdt = terms.data ? (direction === "sell" && holding < BigInt(terms.data.maxUsdt) ? holding : BigInt(terms.data.maxUsdt)) : 0n;
  const over = value > maxUsdt;
  const rate = terms.data?.rate ?? null;
  const toman = direction === "sell" ? tomanFor(value, rate) : tomanToPayFor(value, rate);
  const named = !!terms.data?.name.checked && !terms.data.name.sarrafNotCertified;
  const open = (orders.data?.orders ?? []).find((o) => o.role === "customer" && OPEN_ORDER.includes(o.state));
  const ready = !busy && named && !open && value > 0n && !over && chosen.length > 0;

  async function request() {
    setBusy(true);
    setError("");
    setMost(null);
    try {
      const r = await tomanCall<{ order: OrderView }>("/toman/orders", {
        direction,
        usdt: value.toString(),
        accounts: chosen.map((c) => ({ ...(c.sheba ? { sheba: c.sheba } : {}), ...(c.card && direction === "buy" ? { card: c.card } : {}), holder: c.holder })),
      });
      nav(`/large-toman?order=${encodeURIComponent(r.order.id)}`);
    } catch (e) {
      setError(errorText(e));
      if (e instanceof TomanError && typeof e.body.mostUsdt === "string") setMost(e.body.mostUsdt);
    } finally {
      setBusy(false);
    }
  }

  if (orderId)
    return (
      <div className="flex flex-col gap-lg">
        <h1 className="text-xl font-medium text-foreground">{t("pageTitle")}</h1>
        <OrderById id={orderId} />
        <Link to="/large-toman" className={`${btn2Cls} text-center`}>
          {t("back")}
        </Link>
      </div>
    );

  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("pageTitle")}</h1>
      <p className="text-sm text-muted">{t("intro")}</p>
      {open ? (
        <Msg>
          {t("openOrder")}{" "}
          <Link className="font-semibold text-primary underline" to={`/large-toman?order=${encodeURIComponent(open.id)}`}>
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
      {terms.isError ? <Msg tone="danger">{errorText(terms.error)}</Msg> : null}

      <Card>
        <div className="flex flex-col gap-md">
          <div className="grid grid-cols-2 gap-sm" role="radiogroup">
            {(["sell", "buy"] as const).map((d) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={direction === d}
                data-testid={`large-${d}`}
                className={direction === d ? btnCls : btn2Cls}
                onClick={() => setDirection(d)}
              >
                {t(`dir.${d}`)}
              </button>
            ))}
          </div>
          {terms.data ? (
            <div className="flex flex-col gap-xs text-sm" data-testid="large-terms">
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("sarraf")}</span>
                <span className="font-semibold" dir="auto">
                  {terms.data.sarraf.name ?? (terms.data.sarraf.handle ? `@${terms.data.sarraf.handle}` : "—")}
                </span>
              </p>
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("indicative")}</span>
                {rate ? <Toman value={rate} /> : <span className="text-muted">—</span>}
              </p>
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("most")}</span>
                <Usdt value={maxUsdt} />
              </p>
              <p className="text-xs text-muted">{t("mostWhy", { days: terms.data.maxWorkingDays })}</p>
            </div>
          ) : null}
          <Field label={t("amount")}>
            <input
              inputMode="decimal"
              dir="ltr"
              data-testid="large-amount"
              className={inputCls}
              value={amount}
              placeholder={maxUsdt > 0n ? formatIou(maxUsdt, 2) : ""}
              onChange={(e) => /^\d*\.?\d{0,6}$/.test(e.target.value) && setAmount(e.target.value)}
            />
          </Field>
          {over ? <p className="text-xs text-danger">{t("overMost")}</p> : null}
          {value > 0n && rate ? (
            <p className="flex flex-wrap justify-between gap-sm text-sm">
              <span className="text-muted">{direction === "sell" ? t("aboutGet") : t("aboutPay")}</span>
              <span className="font-bold text-foreground">
                <Toman value={toman} />
              </span>
            </p>
          ) : null}
          <Field label={direction === "sell" ? t("shebaInto") : t("payFrom")}>
            {usable.length ? (
              <div className="flex flex-col gap-xs">
                {usable.map((c) => {
                  const on = chosen.some((x) => x.id === c.id);
                  return (
                    <label key={c.id} className="flex items-center gap-sm text-sm">
                      <input
                        type={direction === "sell" ? "radio" : "checkbox"}
                        name="large-account"
                        data-testid="large-account"
                        checked={on}
                        onChange={() =>
                          setPicked((p) => {
                            const cur = p.length ? p : chosen.map((x) => x.id);
                            if (direction === "sell") return [c.id];
                            return on ? cur.filter((x) => x !== c.id) : [...cur, c.id].slice(-2);
                          })
                        }
                      />
                      <span dir="auto">
                        {cardTitle(c)} ·{" "}
                        <bdi dir="ltr" className="font-mono text-xs">
                          {c.sheba ? `${c.sheba.slice(0, 4)}…${c.sheba.slice(-4)}` : `…${c.card!.slice(-4)}`}
                        </bdi>
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <p className="text-sm text-muted">{direction === "sell" ? t("noSheba") : t("noAccount")}</p>
            )}
          </Field>
          <p className="text-xs text-muted">{direction === "sell" ? t("shebaWhy") : t("payFromWhy")}</p>
          <Link to="/my-cards" className="text-sm font-medium text-primary underline">
            {t("manageCards")}
          </Link>
          <button type="button" className={btnCls} data-testid="large-request" disabled={!ready} onClick={request}>
            {t("askPrice")}
          </button>
          {error ? <Msg tone="danger">{error}</Msg> : null}
          {most !== null ? (
            <p className="text-sm text-muted">
              {t("mostHere")} <Usdt value={most} />
            </p>
          ) : null}
        </div>
      </Card>
      <OrderList orders={orders.data?.orders ?? []} />
    </div>
  );
}
