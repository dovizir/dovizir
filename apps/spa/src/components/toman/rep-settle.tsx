"use client";

/**
 * Settling with the sarraf, on the representative's screen: what the sarraf
 * asked for and by when, the hawala set aside here, sending toman (to the
 * sarraf or another of its representatives) with the receipt, buying the toman
 * with hawala at the mid rate, and confirming toman another representative sent.
 */
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { decodeAbiParameters, type Hex } from "viem";
import { iouTokenAbi } from "@dovizir/sdk";
import { Card, Field, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { FinishReport, ReceiptImage, ReceiptInput, Toman, Usdt, emptyReceipt, receiptBody, useTomanErrorText } from "@/components/toman/ui";
import { parseTomanInput } from "@/lib/fiat-amount";
import { useAddresses, useIouBalance } from "@/lib/hooks";
import { useReportedTx } from "@/lib/v1d/use-reported-tx";
import { tomanCall, TomanError, useFloat, useHandovers, usePeers, type Figures, type HandoverView, type HawalaQuote, type MyRep } from "@/lib/toman/api";
import { useBankName } from "@/lib/toman/cards";

function useRun() {
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await f();
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

function SendToman({ rep, me }: { rep: MyRep; me: Hex }) {
  const t = useTranslations("toman.settle");
  const tp = useTranslations("toman.desk.pay");
  const bankName = useBankName();
  const { busy, error, run } = useRun();
  const peers = usePeers(true);
  const paying = rep.accounts.filter((a) => a.pays);
  const [amount, setAmount] = useState("");
  const [account, setAccount] = useState("");
  const [method, setMethod] = useState(rep.representative.pays[0] ?? "card");
  const [to, setTo] = useState("sarraf");
  const [receipt, setReceipt] = useState(emptyReceipt);
  const [done, setDone] = useState(false);
  const acct = paying.find((a) => a.id === account) ?? paying[0];
  const typed = parseTomanInput(amount);
  const ready = !!typed && !!acct && !!receipt.image && receipt.code.trim().length >= 3;
  async function send() {
    setDone(false);
    await tomanCall(`/toman/reps/${me}/handovers`, {
      amount: typed,
      account: acct!.id,
      method,
      to: to === "sarraf" ? "sarraf" : { rep: to },
      ...receiptBody(receipt),
    });
    setAmount("");
    setReceipt(emptyReceipt());
    setDone(true);
  }
  return (
    <div className="flex flex-col gap-sm" data-testid="settle-send">
      <p className="text-sm font-semibold text-foreground">{t("sendTitle")}</p>
      <p className="text-xs text-muted">{t("sendHint")}</p>
      <Field label={t("to")}>
        <select className={inputCls} data-testid="settle-to" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="sarraf">{rep.representative.sarraf.name ?? t("theSarraf")}</option>
          {(peers.data?.peers ?? []).map((p) => (
            <option key={p.code} value={p.code}>
              {p.handle ? `@${p.handle}` : t("anotherRep")}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("amountToman")}>
        <input inputMode="numeric" dir="ltr" className={inputCls} data-testid="settle-amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      <Field label={t("fromAccount")}>
        <select className={inputCls} data-testid="settle-account" value={acct?.id ?? ""} onChange={(e) => setAccount(e.target.value)}>
          {paying.map((a) => (
            <option key={a.id} value={a.id}>
              {[a.nickname, bankName(a.bank)].filter(Boolean).join(" · ")}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("how")}>
        <select className={inputCls} data-testid="settle-method" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
          {rep.representative.pays.map((p) => (
            <option key={p} value={p}>
              {tp(p)}
            </option>
          ))}
        </select>
      </Field>
      <ReceiptInput value={receipt} onChange={setReceipt} testId="settle-receipt" hint={t("receiptHint")} />
      <button type="button" className={btnCls} data-testid="settle-send-go" disabled={busy || !ready} onClick={() => run(send)}>
        {t("send")}
      </button>
      {done ? <Msg tone="success">{t("sentNote")}</Msg> : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

export function BuyWithHawala({ me }: { me: Hex }) {
  const t = useTranslations("toman.settle");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const { byTranche } = useIouBalance();
  const { busy, error, run } = useRun();
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<HawalaQuote | null>(null);
  const [done, setDone] = useState(false);
  // Kept until the server has it: this hawala clears the representative's toman only once it is reported.
  const tx = useReportedTx(
    `toman.settle.${me}`,
    async (txHash, quoteId) => {
      await tomanCall(`/toman/reps/${me}/hawala`, { txHash, quote: quoteId }).catch((e) => {
        if (!(e instanceof TomanError && e.code === "recorded" && e.body.reported)) throw e;
      });
      setQuote(null);
      setAmount("");
      setDone(true);
    },
    // Another payment needs another quote, asked for on purpose.
    () => setQuote(null),
  );
  const typed = parseTomanInput(amount);
  const usdt = quote ? BigInt(quote.usdt) : 0n;
  const tranche = byTranche.find((x) => x.balance >= usdt);
  async function ask() {
    setDone(false);
    tx.reset();
    setQuote(await tomanCall<HawalaQuote>(`/toman/reps/${me}/hawala/quote`, { amount: typed }));
  }
  async function pay() {
    if (!quote || !tranche || !address) return;
    const [sarraf] = decodeAbiParameters([{ type: "address" }], quote.payTo);
    await tx.send({ address: addresses.iouToken, abi: iouTokenAbi, functionName: "safeTransferFrom", args: [address, sarraf, tranche.id, usdt, "0x"] }, quote.quote);
  }
  return (
    <div className="flex flex-col gap-sm" data-testid="settle-hawala">
      <p className="text-sm font-semibold text-foreground">{t("hawalaTitle")}</p>
      <p className="text-xs text-muted">{t("hawalaHint")}</p>
      <Field label={t("amountToman")}>
        <input
          inputMode="numeric"
          dir="ltr"
          className={inputCls}
          data-testid="settle-hawala-amount"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setQuote(null);
          }}
        />
      </Field>
      <FinishReport unreported={tx.unreported} busy={busy} onFinish={() => run(tx.again)} />
      {tx.unreported ? null : !quote ? (
        <button type="button" className={btn2Cls} data-testid="settle-hawala-quote" disabled={busy || !typed} onClick={() => run(ask)}>
          {t("quote")}
        </button>
      ) : (
        <>
          <div className="flex flex-col gap-xs rounded-md bg-surface-alt p-md text-sm" data-testid="settle-hawala-terms">
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("midRate")}</span>
              <Toman value={quote.rate} />
            </p>
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("youSend")}</span>
              <span className="font-bold">
                <Usdt value={quote.usdt} />
              </span>
            </p>
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("clears")}</span>
              <Toman value={quote.amount} />
            </p>
          </div>
          {!tranche ? <Msg tone="danger">{t("notEnoughHawala")}</Msg> : null}
          <button type="button" className={btnCls} data-testid="settle-hawala-pay" disabled={busy || !tranche || tx.locked} onClick={() => run(pay)}>
            {t("payHawala")}
          </button>
        </>
      )}
      {done ? <Msg tone="success">{t("hawalaDone")}</Msg> : null}
      {tx.state.status === "error" || tx.state.status === "pending" ? <TxStatus state={tx.state} /> : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** Toman another representative sent here: confirm into a receiving account, or say it has not arrived. */
export function HandoverToConfirm({ h, accounts }: { h: HandoverView; accounts?: { id: string; label: string }[] }) {
  const t = useTranslations("toman.settle");
  const tp = useTranslations("toman.desk.pay");
  const bankName = useBankName();
  const { busy, error, run } = useRun();
  const [account, setAccount] = useState(accounts?.[0]?.id ?? "");
  return (
    <li className="flex flex-col gap-sm py-md" data-testid="handover-in" data-state={h.state}>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="font-medium text-foreground">
          {h.from.handle ? <bdi dir="ltr">@{h.from.handle}</bdi> : t("aRep")}
          {h.from.bank ? ` · ${bankName(h.from.bank)}` : ""} · {tp(h.method)}
        </span>
        <span className="font-bold">
          <Toman value={h.amount} />
        </span>
      </p>
      <p className="text-sm">
        {h.receipt.codeLabel}: <bdi dir="ltr" className="font-mono font-semibold">{h.receipt.code}</bdi>
      </p>
      <ReceiptImage path={`/toman/handovers/${h.id}/receipt`} alt={t("receipt")} />
      {h.state === "sent" ? (
        <>
          <p className="text-xs text-muted">{t("checkBank")}</p>
          {accounts ? (
            <select className={inputCls} data-testid="handover-account" value={account} onChange={(e) => setAccount(e.target.value)} aria-label={t("intoAccount")}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          ) : null}
          <div className="flex gap-sm">
            <button
              type="button"
              className={btnCls}
              data-testid="handover-confirm"
              disabled={busy || (!!accounts && !account)}
              onClick={() => run(() => tomanCall(`/toman/handovers/${h.id}/confirm`, accounts ? { account } : {}))}
            >
              {t("arrived")}
            </button>
            <button type="button" className={btn2Cls} data-testid="handover-not-arrived" disabled={busy} onClick={() => run(() => tomanCall(`/toman/handovers/${h.id}/not-arrived`, {}))}>
              {t("notArrived")}
            </button>
          </div>
        </>
      ) : (
        <p className="text-xs text-muted">{t(`hstate.${h.state}`)}</p>
      )}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </li>
  );
}

export function RepSettle({ rep, me }: { rep: MyRep; me: Hex }) {
  const t = useTranslations("toman.settle");
  const locale = useLocale();
  const bankName = useBankName();
  const float = useFloat(me);
  const handovers = useHandovers();
  const f = rep.figures && "held" in rep.figures ? (rep.figures as Figures) : null;
  const s = f?.settle ?? null;
  const incoming = (handovers.data?.handovers ?? []).filter((h) => h.role === "receiver");
  const outgoing = (handovers.data?.handovers ?? []).filter((h) => h.role === "sender").slice(0, 5);
  const receiving = rep.accounts.filter((a) => a.receives).map((a) => ({ id: a.id, label: [a.nickname, bankName(a.bank)].filter(Boolean).join(" · ") }));
  return (
    <>
      <Card title={t("title")}>
        <div className="flex flex-col gap-md" data-testid="settle" data-state={s?.state ?? "none"}>
          {float.data ? (
            <p className="flex flex-wrap justify-between gap-sm text-sm" data-testid="settle-float">
              <span className="text-muted">{t("float")}</span>
              <Usdt value={BigInt(float.data.usdt) - BigInt(float.data.promised)} />
            </p>
          ) : null}
          <p className="text-xs text-muted">{t("floatHint")}</p>
          {s ? (
            <div className="flex flex-col gap-xs rounded-md bg-surface-alt p-md text-sm">
              <p className="font-medium text-foreground">
                {t("asked")} <Toman value={s.amount} testId="settle-asked" />
              </p>
              <p className="text-xs text-muted">
                {t("by")} {new Date(s.due * 1000).toLocaleString(locale)}
              </p>
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("sentSoFar")}</span>
                <Toman value={s.progress} testId="settle-progress" />
              </p>
              <p className="flex flex-wrap justify-between gap-sm">
                <span className="text-muted">{t("confirmed")}</span>
                <Toman value={s.confirmed} testId="settle-confirmed" />
              </p>
              {s.state === "done" ? <Msg tone="success">{t("done")}</Msg> : s.state === "overdue" ? <Msg tone="danger">{t("overdue")}</Msg> : null}
            </div>
          ) : (
            <p className="text-sm text-muted">{t("noRequest")}</p>
          )}
          <SendToman rep={rep} me={me} />
          <BuyWithHawala me={me} />
          {outgoing.length ? (
            <ul className="divide-y divide-border text-sm">
              {outgoing.map((h) => (
                <li key={h.id} className="flex flex-wrap justify-between gap-sm py-sm" data-testid="handover-out" data-state={h.state}>
                  <span>{h.to.kind === "sarraf" ? (h.to.sarraf.name ?? t("theSarraf")) : h.to.handle ? `@${h.to.handle}` : t("anotherRep")}</span>
                  <span>
                    <Toman value={h.amount} /> · {t(`hstate.${h.state}`)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </Card>
      {incoming.length ? (
        <Card title={t("incoming")}>
          <ul className="divide-y divide-border">
            {incoming.map((h) => (
              <HandoverToConfirm key={h.id} h={h} accounts={receiving} />
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}
