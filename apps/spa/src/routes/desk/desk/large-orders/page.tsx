/**
 * /desk/large-orders: the sarraf's large orders (flows 3 and 4). For a request:
 * the app's suggested split by representative and bank method (every bank
 * limit, branches before shops, the sarraf's own account counts as a branch),
 * what is missing before any firm price, the sarraf's edits, then the firm
 * price (rate + promised finish time). Flow 4: the sarraf puts its own hawala
 * in. Then follow each part; a declined part goes to someone else (or back).
 * The sarraf's own parts are paid or confirmed here too.
 */
"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link, useSearchParams } from "react-router-dom";
import { useAccount } from "wagmi";
import type { Hex } from "viem";
import { iouTokenAbi, tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Field, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { Countdown, FinishReport, Toman, Usdt } from "@/components/toman/ui";
import { MyPartActions, PartLine, syncOrder, useOrderRun } from "@/components/toman/order-part";
import { OrderProgress } from "@/routes/consumer/toman/large";
import { parseTomanInput } from "@/lib/fiat-amount";
import { useAddresses } from "@/lib/hooks";
import { useTx } from "@/lib/v1d/use-v1d";
import { useReportedTx } from "@/lib/v1d/use-reported-tx";
import { tomanCall, useOrder, useOrderPlan, useOrders, TomanError, type EscrowCall, type OrderMethod, type OrderPlan, type OrderView, type PlanPart } from "@/lib/toman/api";
import { useBankName } from "@/lib/toman/cards";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";
import { ProblemLink } from "@/components/toman/problem-link";
import { AwaitingAnswers, BeforeFunding } from "@/components/toman/answer";
import { TomanOwed } from "@/components/toman/owed";

const METHODS: OrderMethod[] = ["card", "pol", "paya", "satna"];

const customerName = (o: OrderView, fallback: string) => o.customer?.checkedName?.name ?? (o.customer?.handle ? `@${o.customer.handle}` : fallback);

function OrderList({ orders, current }: { orders: OrderView[]; current: string | null }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const mine = orders.filter((o) => o.role === "sarraf");
  if (!mine.length) return <p className="text-sm text-muted">{t("deskNone")}</p>;
  return (
    <ul className="divide-y divide-border rounded-lg bg-surface shadow-card">
      {mine.map((o) => (
        <li key={o.id}>
          <Link
            to={`/desk/large-orders?id=${encodeURIComponent(o.id)}`}
            data-testid="desk-order-row"
            className={`flex flex-wrap items-center justify-between gap-sm p-md ${current === o.id ? "bg-primary/5" : ""}`}
          >
            <span className="min-w-0 text-sm">
              <span className="block font-medium text-foreground" dir="auto">
                {t(`deskDir.${o.direction}`)} · <Usdt value={o.usdt} /> · {customerName(o, t("customer"))}
              </span>
              <span className="block text-xs text-muted">{new Date(o.createdAt * 1000).toLocaleString(locale)}</span>
            </span>
            <span className="rounded-full bg-surface-alt px-sm py-xs text-xs text-foreground">
              {t(`state.${o.state}`)}
              {o.needsReassign?.length ? ` · ${t("needsReassignN", { n: o.needsReassign.length })}` : ""}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** The suggested split, editable: who, how, how much, from (or into) which account, on which day. */
function PlanEditor({ o }: { o: OrderView }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const bankName = useBankName();
  const { busy, error, run, refresh } = useOrderRun();
  const [rateText, setRateText] = useState("");
  const [days, setDays] = useState(1);
  const rate = rateText ? (parseTomanInput(rateText) ?? "") : "";
  const plan = useOrderPlan(o.id, rate, days);
  const [parts, setParts] = useState<PlanPart[] | null>(null);
  const [edited, setEdited] = useState(false);
  const [checked, setChecked] = useState<OrderPlan | null>(null);
  useEffect(() => {
    if (plan.data && !edited) setParts(plan.data.parts);
  }, [plan.data, edited]);
  const p = checked && edited ? checked : plan.data;
  const shown = parts ?? [];
  const sum = shown.reduce((s, x) => s + BigInt(x.toman || "0"), 0n);
  const short = plan.data ? BigInt(plan.data.toman) - sum : 0n;
  const flow4 = o.direction === "buy";

  const set = (i: number, patch: Partial<PlanPart>) => {
    setEdited(true);
    setChecked(null);
    setParts(shown.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  };
  const body = (dryRun: boolean) => ({
    rate: plan.data!.rate,
    workingDays: days,
    ...(edited ? { parts: shown.map((x) => ({ rep: x.rep, method: x.method, toman: x.toman, account: x.account, customerAccount: x.customerAccount, day: x.day })) } : {}),
    ...(dryRun ? { dryRun: true } : {}),
  });
  async function check() {
    try {
      const r = await tomanCall<{ plan: OrderPlan }>(`/toman/orders/${encodeURIComponent(o.id)}/quote`, body(true));
      setChecked(r.plan);
    } catch (e) {
      if (e instanceof TomanError && e.body.plan) setChecked(e.body.plan as OrderPlan);
      throw e;
    }
  }
  async function quote() {
    try {
      await tomanCall(`/toman/orders/${encodeURIComponent(o.id)}/quote`, body(false));
    } catch (e) {
      if (e instanceof TomanError && e.body.plan) setChecked(e.body.plan as OrderPlan);
      throw e;
    }
    setEdited(false);
    await refresh();
  }

  return (
    <div className="flex flex-col gap-md" data-testid="desk-plan">
      <div className="grid grid-cols-2 gap-sm">
        <Field label={t("firmRateToman")}>
          <input
            inputMode="numeric"
            dir="ltr"
            data-testid="desk-rate"
            className={inputCls}
            value={rateText}
            placeholder={plan.data ? new Intl.NumberFormat(locale).format(BigInt(plan.data.rate)) : ""}
            onChange={(e) => setRateText(e.target.value)}
          />
        </Field>
        <Field label={t("workingDays")}>
          <select data-testid="desk-days" className={inputCls} value={days} onChange={(e) => (setDays(Number(e.target.value)), setEdited(false), setChecked(null))}>
            {[1, 2, 3, 4, 5].map((d) => (
              <option key={d} value={d}>
                {t("daysN", { n: d })}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {plan.data ? (
        <>
          <p className="flex flex-wrap justify-between gap-sm text-sm">
            <span className="text-muted">{flow4 ? t("customerPays") : t("customerGets")}</span>
            <Toman value={plan.data.toman} />
          </p>
          <p className="flex flex-wrap justify-between gap-sm text-sm">
            <span className="text-muted">{t("finishBy")}</span>
            <span>{new Date(plan.data.finishBy * 1000).toLocaleString(locale, { weekday: "long", hour: "2-digit", minute: "2-digit" })}</span>
          </p>
          {BigInt(plan.data.shortfall) > 0n ? (
            <Msg tone="danger">
              <span data-testid="desk-shortfall" data-toman={plan.data.shortfall}>
                {flow4 ? t("shortfallBuy") : t("shortfallSell")} <Toman value={plan.data.shortfall} />
              </span>
            </Msg>
          ) : null}
          {plan.data.lateMethods.length ? <p className="text-xs text-muted">{t("lateMethods", { methods: plan.data.lateMethods.map((m) => t(`method.${m}`)).join("، ") })}</p> : null}
          <ul className="flex flex-col gap-sm" data-testid="desk-plan-parts" data-n={shown.length}>
            {shown.map((x, i) => {
              const cand = plan.data!.candidates.find((c) => c.rep === x.rep);
              return (
                <li key={i} className="flex flex-col gap-xs rounded-md bg-surface-alt p-sm" data-testid="desk-plan-part">
                  <div className="flex flex-wrap items-center justify-between gap-sm text-sm">
                    <span className="font-medium">{t("partN", { n: i + 1 })}</span>
                    <span className="text-xs text-muted">{t(`role.${x.role}`)}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-xs">
                    <select
                      aria-label={t("representative")}
                      className={inputCls}
                      value={x.rep}
                      onChange={(e) => {
                        const c = plan.data!.candidates.find((y) => y.rep === e.target.value)!;
                        set(i, { rep: c.rep, role: c.role, handle: c.handle, account: c.accounts[0]?.id ?? "" });
                      }}
                    >
                      {plan.data!.candidates.map((c) => (
                        <option key={c.rep} value={c.rep}>
                          {c.role === "sarraf" ? t("theSarraf") : c.handle ? `@${c.handle}` : t(`role.${c.role}`)}
                        </option>
                      ))}
                    </select>
                    <select aria-label={t("methodLabel")} className={inputCls} value={x.method} onChange={(e) => set(i, { method: e.target.value as OrderMethod })}>
                      {METHODS.map((m) => (
                        <option key={m} value={m}>
                          {t(`method.${m}`)}
                        </option>
                      ))}
                    </select>
                    <select aria-label={t("accountLabel")} className={inputCls} value={x.account} onChange={(e) => set(i, { account: e.target.value })}>
                      {(cand?.accounts ?? []).filter((a) => (flow4 ? a.receives && a.hasNumber : a.pays)).map((a) => (
                        <option key={a.id} value={a.id}>
                          {bankName(a.bank)} · {t(`acctKind.${a.kind}`)}
                        </option>
                      ))}
                    </select>
                    <select aria-label={t("dayLabel")} className={inputCls} value={x.day} onChange={(e) => set(i, { day: Number(e.target.value) })}>
                      {plan.data!.days.map((d, k) => (
                        <option key={k} value={k}>
                          {new Date(d * 1000).toLocaleDateString(locale, { weekday: "short", day: "numeric" })}
                        </option>
                      ))}
                    </select>
                    {flow4 && plan.data!.customerAccounts.length > 1 ? (
                      <select aria-label={t("customerAccount")} className={inputCls} value={x.customerAccount} onChange={(e) => set(i, { customerAccount: e.target.value })}>
                        {plan.data!.customerAccounts.map((c, k) => (
                          <option key={c} value={c}>
                            {o.customer?.accounts?.[k] ? `${o.customer.accounts[k]!.holder} ${o.customer.accounts[k]!.ends}` : c}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <input
                      inputMode="numeric"
                      dir="ltr"
                      aria-label={t("tomanLabel")}
                      data-testid="desk-plan-toman"
                      className={inputCls}
                      value={x.toman}
                      onChange={(e) => /^\d{0,16}$/.test(e.target.value) && set(i, { toman: e.target.value })}
                    />
                  </div>
                  <button type="button" className="self-end text-xs text-danger underline" onClick={() => (setEdited(true), setChecked(null), setParts(shown.filter((_y, j) => j !== i)))}>
                    {t("removePart")}
                  </button>
                </li>
              );
            })}
          </ul>
          {plan.data.candidates.length ? (
            <button
              type="button"
              className={btn2Cls}
              disabled={shown.length >= 12}
              onClick={() => {
                const c = plan.data!.candidates[0]!;
                setEdited(true);
                setChecked(null);
                setParts([...shown, { rep: c.rep, handle: c.handle, role: c.role, method: flow4 ? "paya" : "pol", toman: short > 0n ? String(short) : "0", account: c.accounts[0]?.id ?? "", customerAccount: plan.data!.customerAccounts[0]!, day: 0, payOn: 0, arrivesAt: 0 }]);
              }}
            >
              {t("addPart")}
            </button>
          ) : null}
          {edited && short !== 0n ? (
            <p className="text-xs text-danger">
              {short > 0n ? t("editShort") : t("editOver")} <Toman value={short > 0n ? short : -short} />
            </p>
          ) : null}
          {p?.violations.length ? (
            <ul className="list-disc ps-lg text-xs text-danger" data-testid="desk-violations">
              {p.violations.map((v) => (
                <li key={v} dir="ltr">
                  {v}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex gap-sm">
            {edited ? (
              <button type="button" className={`${btn2Cls} flex-1`} disabled={busy} onClick={() => run(check)}>
                {t("checkPlan")}
              </button>
            ) : null}
            {edited ? (
              <button type="button" className={`${btn2Cls} flex-1`} disabled={busy} onClick={() => (setEdited(false), setChecked(null))}>
                {t("resetPlan")}
              </button>
            ) : null}
          </div>
          <button type="button" className={btnCls} data-testid="desk-quote" disabled={busy || (!edited && BigInt(plan.data.shortfall) > 0n) || !shown.length} onClick={() => run(quote)}>
            {t("giveFirmPrice")}
          </button>
          <p className="text-xs text-muted">{flow4 ? t("quoteNoteBuy") : t("quoteNoteSell")}</p>
        </>
      ) : plan.isError ? (
        <Msg tone="danger">{t("planError")}</Msg>
      ) : (
        <p className="text-sm text-muted">…</p>
      )}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** Send the escrow calls of a reassignment, one by one, then sync. */
function useSendCalls(o: OrderView) {
  const tx = useTx();
  async function send(calls: EscrowCall[]) {
    for (const c of calls) {
      const args =
        c.fn === "assignPayer" ? [BigInt(c.args[0]!), BigInt(c.args[1]!), c.args[2] as Hex] : [BigInt(c.args[0]!), BigInt(c.args[1]!), ...(c.fn === "splitPart" ? [BigInt(c.args[2]!)] : [])];
      const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: c.fn, args: args as never });
      if (!h) return false;
    }
    await syncOrder(o.id);
    return true;
  }
  return { tx, send };
}

function Reassign({ o, idx }: { o: OrderView; idx: number }) {
  const late = !!o.late;
  const t = useTranslations("toman.large");
  const { busy, error, run, refresh } = useOrderRun();
  const { tx, send } = useSendCalls(o);
  const [proposal, setProposal] = useState<{ calls: EscrowCall[]; parts: { idx: number; handle: string | null; toman: string | null; method: OrderMethod | null; rep: string | null }[] } | null>(null);
  const ask = (giveBack: boolean) =>
    run(async () => {
      const r = await tomanCall<NonNullable<typeof proposal>>(`/toman/orders/${encodeURIComponent(o.id)}/reassign`, { idx, ...(giveBack ? { giveBack: true } : {}) });
      setProposal(r);
      if (giveBack) {
        await send(r.calls);
        setProposal(null);
        await refresh();
      }
    });
  return (
    <div className="flex flex-col gap-sm rounded-md border border-danger/40 p-sm" data-testid="desk-reassign" data-idx={idx}>
      <p className="text-sm text-danger">{late ? t("lateDesk") : t("declinedPart", { n: idx + 1 })}</p>
      {proposal && proposal.parts.some((x) => x.rep) ? (
        <>
          <ul className="text-sm">
            {proposal.parts.map((x) => (
              <li key={x.idx} className="flex flex-wrap justify-between gap-sm">
                <span>{x.handle ? `@${x.handle}` : t("theSarraf")} · {x.method ? t(`method.${x.method}`) : ""}</span>
                {x.toman ? <Toman value={x.toman} /> : null}
              </li>
            ))}
          </ul>
          <button type="button" className={btnCls} data-testid="desk-reassign-send" disabled={busy || tx.state.status === "pending"} onClick={() => run(async () => (await send(proposal.calls), setProposal(null), await refresh()))}>
            {t("sendReassign", { n: proposal.calls.length })}
          </button>
        </>
      ) : (
        <div className="flex gap-sm">
          {!late ? (
            <button type="button" className={`${btnCls} flex-1`} data-testid="desk-reassign-ask" disabled={busy} onClick={() => ask(false)}>
              {t("giveOthers")}
            </button>
          ) : null}
          <button type="button" className={`${btn2Cls} flex-1`} data-testid="desk-give-back" disabled={busy || tx.state.status === "pending"} onClick={() => ask(true)}>
            {t("giveBack")}
          </button>
        </div>
      )}
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

function DeskOrder({ o }: { o: OrderView }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const { busy, error, run, refresh } = useOrderRun();
  const tx = useReportedTx(`toman.order.${o.id}`, async (hash) => (await syncOrder(o.id, hash), await refresh()));
  const flow4 = o.direction === "buy";
  async function fund() {
    if (!o.fund?.trancheId || !address) return;
    await tx.send({
      address: addresses.iouToken,
      abi: iouTokenAbi,
      functionName: "safeTransferFrom",
      args: [address, o.fund.escrow, BigInt(o.fund.trancheId), BigInt(o.fund.usdt), o.fund.data],
    });
  }
  const mineIdx = (p: OrderView["parts"][number]) => p.representativeAddress?.toLowerCase() === address?.toLowerCase();
  return (
    <Card title={t(`deskDir.${o.direction}`)}>
      <div className="flex flex-col gap-md" data-testid="desk-order" data-state={o.state} data-direction={o.direction}>
        <div className="flex flex-col gap-xs text-sm">
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("customer")}</span>
            <span className="font-semibold" dir="auto">
              {customerName(o, "—")}
            </span>
          </p>
          {o.customer?.checkedName ? <p className="text-xs text-muted">{t("checkedBy", { sarraf: o.customer.checkedName.by.name ?? "—" })}</p> : null}
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("amount")}</span>
            <Usdt value={o.usdt} />
          </p>
          {o.customer?.accounts?.length ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{flow4 ? t("fromAccounts") : t("intoAccount")}</span>
              <span className="text-end" dir="auto">
                {o.customer.accounts.map((a) => `${a.holder} ${a.ends}`).join(" · ")}
              </span>
            </p>
          ) : null}
          {o.toman ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{flow4 ? t("customerPays") : t("customerGets")}</span>
              <Toman value={o.toman} />
            </p>
          ) : null}
          {o.finishBy ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("finishBy")}</span>
              <span>{new Date(o.finishBy * 1000).toLocaleString(locale, { weekday: "long", hour: "2-digit", minute: "2-digit" })}</span>
            </p>
          ) : null}
        </div>

        {o.state === "asking" ? <PlanEditor o={o} /> : null}
        {o.state === "quoted" && o.quoteUntil ? (
          <p className="text-sm text-muted">
            {flow4 ? t("fundWithin") : t("customerAccepts")} <Countdown until={o.quoteUntil} />
          </p>
        ) : null}
        {o.state === "quoted" && flow4 ? (
          <>
            <BeforeFunding owner />
            <button type="button" className={btnCls} data-testid="desk-fund" disabled={busy || !o.fund || tx.locked || tx.unreported} onClick={() => run(fund)}>
              {t("putHawala")}
            </button>
          </>
        ) : null}
        <FinishReport unreported={tx.unreported} busy={busy} onFinish={() => run(tx.again)} />
        {o.state === "asking" || (o.state === "quoted" && !o.escrow) ? (
          <button type="button" className={btn2Cls} data-testid="desk-decline" disabled={busy} onClick={() => run(async () => (await tomanCall(`/toman/orders/${encodeURIComponent(o.id)}/decline`, {}), await refresh()))}>
            {t("noPrice")}
          </button>
        ) : null}

        <OrderProgress o={o} />
        {o.state !== "asking" && o.parts.length ? (
          <ul className="divide-y divide-border">
            {o.parts.map((p) => (
              <PartLine key={p.idx} o={o} p={p}>
                {o.state === "funded" && p.offer && p.offer !== "none" ? (
                  <p className="text-xs text-muted">
                    {t(`offer.${p.offer}`)}
                    {p.offer === "offered" && p.answerBy ? (
                      <>
                        {" "}
                        <Countdown until={p.answerBy} />
                      </>
                    ) : null}
                  </p>
                ) : null}
                {o.needsReassign?.includes(p.idx) ? <Reassign o={o} idx={p.idx} /> : mineIdx(p) ? <MyPartActions o={o} p={p} /> : null}
                {o.escrow ? <ProblemLink dealId={o.escrow.dealId} partId={p.idx} state={p.state} counted={p.silence?.counted} of={o.parts.length} desk /> : null}
              </PartLine>
            ))}
          </ul>
        ) : null}
        {o.state === "done" ? <Msg tone="success">{t("deskDone")}</Msg> : null}
        <TxStatus state={tx.state} />
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

function DeskOrderById({ id }: { id: string }) {
  const q = useOrder(id);
  if (!q.data) return null;
  return <DeskOrder key={q.data.id} o={q.data} />;
}

export default function DeskLargeOrdersPage() {
  const t = useTranslations("toman.large");
  const [params] = useSearchParams();
  const id = params.get("id");
  const orders = useOrders(6_000);
  return (
    <div className="flex max-w-[48rem] flex-col gap-xl">
      <header>
        <h1 className="font-heading text-lg font-semibold text-foreground">{t("deskTitle")}</h1>
        <p className="mt-xs text-sm text-muted">{t("deskSubtitle")}</p>
      </header>
      <AwaitingAnswers showMine />
      <TomanOwed />
      {id ? <DeskOrderById id={id} /> : null}
      <OrderList orders={orders.data?.orders ?? []} current={id} />
    </div>
  );
}
