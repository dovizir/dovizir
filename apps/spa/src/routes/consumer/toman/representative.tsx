/**
 * /representative: the representative (نماینده) section of a shop's or a
 * branch's app. Open / closed, requests with a countdown, the payment to make
 * (copy the card, check the name, attach the receipt and کد پیگیری), the
 * toman balance with the entries to sign, the accounts, the shop's own toman,
 * and the printed QR code customers scan. Flow 2: the کارتخوان risks, buy
 * requests to hold, "Toman received", and settling with the sarraf.
 */
"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Field, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { QrCode } from "@/components/notes/qr-code";
import { Countdown, Toman, Usdt, useTomanErrorText } from "@/components/toman/ui";
import { parseTomanInput } from "@/lib/fiat-amount";
import { useTx } from "@/lib/v1d/use-v1d";
import { useRampSession } from "@/lib/ramp-auth";
import {
  sellLink,
  tomanCall,
  useLedger,
  useMyRep,
  useRepCode,
  useSales,
  useTomanSigner,
  type Figures,
  type LedgerEntry,
  type MyRep,
  type SaleView,
} from "@/lib/toman/api";
import { BANKS, bankOfCard, groupCard, luhnOk, shebaOk, useBankName } from "@/lib/toman/cards";
import { SignEntries } from "@/components/toman/sign-entries";
import { PosRisks, RepPurchases } from "@/components/toman/rep-purchases";
import { RepSettle } from "@/components/toman/rep-settle";
import { RepOrders } from "@/components/toman/rep-orders";
import { AwaitingAnswers, BeforeMark, ReleaseNow, SilenceNote } from "@/components/toman/answer";
import { SaleProblems } from "@/components/toman/customer-sale";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

const CODE_LABELS = ["کد پیگیری", "شماره ارجاع", "شماره مرجع", "کد رهگیری"];

function useRefresh() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ["toman"] });
}

function useRun() {
  const errorText = useTomanErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await f();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

const who = (s: SaleView, t: (k: "customer") => string) =>
  s.customer?.checkedName?.name ?? (s.customer?.handle ? `@${s.customer.handle}` : t("customer"));

function OpenSwitch({ rep }: { rep: MyRep }) {
  const t = useTranslations("toman.rep");
  const refresh = useRefresh();
  const { busy, error, run } = useRun();
  const open = rep.representative.open;
  const f = rep.figures && "held" in rep.figures ? rep.figures : null;
  return (
    <Card title={t("shopTitle")}>
      <div className="flex flex-col gap-md">
        <button
          type="button"
          data-testid="rep-open"
          data-open={open ? "1" : "0"}
          disabled={busy || rep.representative.paused}
          className={open ? btnCls : btn2Cls}
          onClick={() => run(async () => (await tomanCall("/toman/rep/self", { open: !open }), await refresh()))}
        >
          {open ? t("openNow") : t("closedNow")}
        </button>
        <p className="text-xs text-muted">{open ? t("openHint") : t("closedHint")}</p>
        {rep.representative.paused ? <Msg tone="danger">{t("paused")}</Msg> : null}
        <button
          type="button"
          data-testid="rep-used-up"
          className={btn2Cls}
          disabled={busy}
          onClick={() => run(async () => (await tomanCall("/toman/rep/self", { usedUpToday: f?.stopReceiving !== "limit-used-up" }), await refresh()))}
        >
          {f?.stopReceiving === "limit-used-up" ? t("usedUpUndo") : t("usedUp")}
        </button>
        <p className="text-xs text-muted">{t("usedUpHint")}</p>
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

function RequestRow({ s }: { s: SaleView }) {
  const t = useTranslations("toman.rep");
  const refresh = useRefresh();
  const { busy, error, run } = useRun();
  const answer = (accept: boolean) => run(async () => (await tomanCall(`/toman/sales/${s.id}/answer`, { accept }), await refresh()));
  return (
    <li className="flex flex-col gap-sm py-md" data-testid="rep-request" data-state={s.state}>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="font-medium text-foreground" dir="auto">{who(s, t)}</span>
        <span className="font-bold">
          <Toman value={s.toman} />
        </span>
      </p>
      <p className="text-xs text-muted">
        {t(`methods.${s.method}`)} · <Usdt value={s.usdt} />
      </p>
      {BigInt(s.fromOwnToman) > 0n ? (
        <p className="text-xs text-foreground">
          {t("fromOwn")} <Toman value={s.fromOwnToman} />
        </p>
      ) : null}
      {s.answerBy ? (
        <p className="text-xs text-muted">
          {t("answerIn")} <Countdown until={s.answerBy} testId="rep-countdown" />
        </p>
      ) : null}
      <div className="flex gap-sm">
        <button type="button" className={btnCls} data-testid="rep-accept" disabled={busy} onClick={() => answer(true)}>
          {t("accept")}
        </button>
        <button type="button" className={btn2Cls} data-testid="rep-reject" disabled={busy} onClick={() => answer(false)}>
          {t("reject")}
        </button>
      </div>
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </li>
  );
}

function readFile(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

/** One payment to make: the card, the name check, the receipt, marking it sent. */
function ToPay({ s }: { s: SaleView }) {
  const t = useTranslations("toman.rep");
  const refresh = useRefresh();
  const session = useRampSession();
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [image, setImage] = useState<string | null>(null);
  const [tooBig, setTooBig] = useState(false);
  const [code, setCode] = useState("");
  const [label, setLabel] = useState(CODE_LABELS[0]!);
  const [copied, setCopied] = useState(false);
  const card = useQuery({
    queryKey: ["toman", "card", s.id],
    enabled: s.state === "funded",
    retry: false,
    queryFn: () => session.wrap(() => tomanCall<{ card: { card?: string; sheba?: string; holder: string }; bank: string | null }>(`/toman/sales/${s.id}/card`)),
  });
  const bankName = useBankName();
  const number = card.data?.card.card ?? card.data?.card.sheba ?? "";

  async function markSent() {
    if (!image || !s.escrow) return;
    const r = await tomanCall<{ receiptHash: Hex; codeHash: Hex; dealId: string; partIds: number[] }>(`/toman/sales/${s.id}/receipt`, {
      image,
      code: code.trim(),
      codeLabel: label,
    });
    const id = BigInt(r.dealId);
    const hash =
      r.partIds.length === 1
        ? await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "markSent", args: [id, BigInt(r.partIds[0]!), r.receiptHash, r.codeHash] })
        : await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "markSentMany", args: [id, r.partIds.map(BigInt), r.receiptHash, r.codeHash] });
    if (hash) {
      await tomanCall(`/toman/sales/${s.id}/sync`, { txHash: hash });
      await refresh();
    }
  }
  async function cannotPay() {
    if (!s.escrow) return;
    for (const p of s.escrow.parts.filter((x) => x.state === "waiting")) {
      const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "returnToOwner", args: [BigInt(s.escrow.dealId), BigInt(p.id)] });
      if (!h) return;
    }
    await tomanCall(`/toman/sales/${s.id}/sync`, {});
    await refresh();
  }

  return (
    <li className="flex flex-col gap-md py-md" data-testid="rep-pay">
      <p className="text-sm font-semibold text-foreground">{t("payNow")}</p>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="text-muted">{t("amount")}</span>
        <span className="text-lg font-bold">
          <Toman value={s.toman} />
        </span>
      </p>
      {BigInt(s.fromOwnToman) > 0n ? (
        <p className="text-xs text-muted">
          {t("ofWhichOwn")} <Toman value={s.fromOwnToman} />
        </p>
      ) : null}
      <p className="text-xs text-muted">
        {t(`methods.${s.method}`)} · {who(s, t)}
        {s.customer?.checkedName ? ` · ${t("checkedBy", { sarraf: s.customer.checkedName.by.name ?? "—" })}` : ""}
      </p>
      {s.payBy ? (
        <p className="text-sm text-muted">
          {t("markWithin")} <Countdown until={s.payBy} />
        </p>
      ) : null}
      {card.data ? (
        <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-md">
          <p className="text-xs text-muted">{s.method === "card" ? t("cardNumber") : t("sheba")}</p>
          <p className="text-lg font-semibold text-foreground">
            <bdi dir="ltr" className="font-mono" data-testid="rep-card-number">
              {card.data.card.card ? groupCard(card.data.card.card) : card.data.card.sheba}
            </bdi>
          </p>
          {/* The app names the card's bank from its number; the representative still checks the name in their bank app. */}
          {bankName(card.data.bank ?? (card.data.card.card ? bankOfCard(card.data.card.card) : null)) ? (
            <p className="text-xs text-muted" data-testid="rep-card-bank">
              {bankName(card.data.bank ?? (card.data.card.card ? bankOfCard(card.data.card.card) : null))}
            </p>
          ) : null}
          <button
            type="button"
            className={btn2Cls}
            data-testid="rep-copy-card"
            onClick={() => void navigator.clipboard?.writeText(number).then(() => setCopied(true), () => setCopied(false))}
          >
            {copied ? t("copied") : t("copy")}
          </button>
          <p className="text-xs text-muted">{t("holder")}</p>
          <p className="text-base font-semibold text-foreground" dir="auto" data-testid="rep-holder">
            {card.data.card.holder}
          </p>
          <Msg tone="danger">{t("checkName")}</Msg>
        </div>
      ) : card.isError ? (
        <Msg tone="danger">{t("cardGone")}</Msg>
      ) : (
        <p className="text-sm text-muted">…</p>
      )}
      <Field label={t("receipt")}>
        {/* The browser's own file control speaks the phone's language, not the app's: a labelled button instead. */}
        <label className={`${btn2Cls} cursor-pointer text-center`}>
          {t("chooseReceipt")}
          <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          data-testid="rep-receipt-file"
          className="sr-only"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            setTooBig(false);
            setImage(null);
            if (!f) return;
            if (f.size > 3 * 1024 * 1024) return setTooBig(true);
            setImage(await readFile(f));
          }}
          />
        </label>
      </Field>
      {tooBig ? <p className="text-xs text-danger">{t("tooBig")}</p> : null}
      {image ? <img src={image} alt={t("receipt")} className="max-h-48 rounded-md object-contain" /> : null}
      <div className="flex gap-sm">
        <select data-testid="rep-code-label" className={`${inputCls} w-auto`} value={label} onChange={(e) => setLabel(e.target.value)} aria-label={t("codeLabel")}>
          {CODE_LABELS.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <input inputMode="numeric" dir="ltr" data-testid="rep-code" className={inputCls} value={code} maxLength={40} onChange={(e) => setCode(e.target.value)} aria-label={t("code")} placeholder={t("code")} />
      </div>
      <p className="text-xs text-muted">{t("codeHint")}</p>
      <BeforeMark releases />
      <button type="button" className={btnCls} data-testid="rep-mark-sent" disabled={busy || !image || code.trim().length < 3 || tx.state.status === "pending"} onClick={() => run(markSent)}>
        {t("markSent")}
      </button>
      <button type="button" className={btn2Cls} data-testid="rep-cannot-pay" disabled={busy || tx.state.status === "pending"} onClick={() => run(cannotPay)}>
        {t("cannotPay")}
      </button>
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </li>
  );
}

function Requests() {
  const t = useTranslations("toman.rep");
  const ts = useTranslations("toman.state");
  const sales = useSales(3_000);
  const mine = (sales.data?.sales ?? []).filter((s) => s.role === "representative");
  const asking = mine.filter((s) => s.state === "asking");
  const toPay = mine.filter((s) => s.state === "funded");
  const rest = mine.filter((s) => s.state !== "asking" && s.state !== "funded").slice(0, 10);
  return (
    <>
      <Card title={t("requests")}>
        {asking.length ? (
          <ul className="divide-y divide-border">
            {asking.map((s) => (
              <RequestRow key={s.id} s={s} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">{t("noRequests")}</p>
        )}
      </Card>
      {toPay.length ? (
        <Card title={t("toPay")}>
          <ul className="divide-y divide-border">
            {toPay.map((s) => (
              <ToPay key={s.id} s={s} />
            ))}
          </ul>
        </Card>
      ) : null}
      {rest.length ? (
        <Card title={t("recent")}>
          <ul className="divide-y divide-border">
            {rest.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-sm py-sm text-sm" data-testid="rep-request" data-state={s.state}>
                <span dir="auto">
                  {who(s, t)} · <Toman value={s.toman} />
                </span>
                <span className="rounded-full bg-surface-alt px-sm py-xs text-xs">{ts(s.state)}</span>
                {s.state === "sent" || s.state === "disputed" ? (
                  <div className="flex w-full flex-col gap-xs">
                    <SilenceNote silence={s.silence} mine={false} />
                    <ReleaseNow
                      silence={s.silence}
                      parts={(s.escrow?.parts ?? []).filter((x) => x.state === "sent").map((x) => ({ dealId: s.escrow!.dealId, partId: x.id }))}
                      onDone={() => tomanCall(`/toman/sales/${s.id}/sync`, {})}
                    />
                    <SaleProblems sale={s} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}

function Balance({ rep, me }: { rep: MyRep; me: Hex }) {
  const t = useTranslations("toman.rep");
  const bankName = useBankName();
  const ledger = useLedger(me);
  const refresh = useRefresh();
  const { busy, error, run } = useRun();
  const [amount, setAmount] = useState("");
  const [account, setAccount] = useState("");
  const f = rep.figures && "held" in rep.figures ? (rep.figures as Figures) : null;
  const typed = parseTomanInput(amount);
  const acct = account || rep.accounts[0]?.id || "";
  return (
    <Card title={t("balance")}>
      <div className="flex flex-col gap-md" data-testid="rep-balance">
        {rep.figures && "tampered" in rep.figures ? <Msg tone="danger">{t("tampered")}</Msg> : null}
        {f ? (
          <div className="grid grid-cols-2 gap-md text-sm">
            <div>
              <p className="text-xs text-muted">{t("held")}</p>
              <p className="font-bold">
                <Toman value={f.held} testId="rep-held" />
              </p>
            </div>
            <div>
              <p className="text-xs text-muted">{t("ready")}</p>
              <p className="font-bold">
                <Toman value={f.readyToPay} testId="rep-ready" />
              </p>
            </div>
            <div>
              <p className="text-xs text-muted">{t("onItsWay")}</p>
              <p className="font-medium">
                <Toman value={f.onItsWay} testId="rep-way" />
              </p>
            </div>
            <div>
              <p className="text-xs text-muted">{t("commission")}</p>
              <p className="font-medium">
                <Toman value={f.commissionEarned} testId="rep-commission" />
              </p>
            </div>
          </div>
        ) : null}
        <p className="text-xs text-muted">{t("heldHint")}</p>
        {f?.stopReceiving ? <Msg tone="danger">{t(`stop.${f.stopReceiving}` as "stop.paused")}</Msg> : null}
        {ledger.data ? <SignEntries rep={me} side="representative" entries={ledger.data.entries} testId="rep-entry" buttonId="rep-sign" /> : null}

        <div className="flex flex-col gap-sm border-t border-border pt-md">
          <p className="text-sm font-medium text-foreground">{t("fromSarraf")}</p>
          <p className="text-xs text-muted">{t("fromSarrafHint")}</p>
          <input inputMode="numeric" dir="ltr" data-testid="rep-from-sarraf-amount" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={t("amountToman")} placeholder={t("amountToman")} />
          <select data-testid="rep-from-sarraf-account" className={inputCls} value={acct} onChange={(e) => setAccount(e.target.value)} aria-label={t("intoAccount")}>
            {rep.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.nickname || bankName(a.bank)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={btn2Cls}
            data-testid="rep-from-sarraf-save"
            disabled={busy || !typed || !acct}
            onClick={() =>
              run(async () => {
                await tomanCall(`/toman/reps/${me}/ledger`, { entries: [{ kind: "receive", amount: typed, account: acct, method: "transfer", ref: `from-sarraf-${Date.now()}` }] });
                setAmount("");
                await refresh();
              })
            }
          >
            {t("record")}
          </button>
        </div>
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

function Accounts({ rep }: { rep: MyRep }) {
  const t = useTranslations("toman.rep");
  const bankName = useBankName();
  const refresh = useRefresh();
  const { busy, error, run } = useRun();
  const [bank, setBank] = useState(BANKS[0]!.code);
  const [kind, setKind] = useState<"personal" | "business">("personal");
  const [pays, setPays] = useState(true);
  const [receives, setReceives] = useState(true);
  const [nickname, setNickname] = useState("");
  const [adding, setAdding] = useState(false);
  // Optional: the numbers customers of a large purchase pay into (kept encrypted; shown only to that part's customer).
  const [cardNo, setCardNo] = useState("");
  const [shebaNo, setShebaNo] = useState("");
  const [holder, setHolder] = useState("");
  const cardDigits = cardNo.replace(/\D/g, "");
  const shebaText = shebaNo.replace(/\s/g, "").toUpperCase();
  const cardBad = cardDigits !== "" && !(cardDigits.length === 16 && luhnOk(cardDigits));
  const shebaBad = shebaText !== "" && !shebaOk(shebaText);
  const needHolder = (cardDigits !== "" || shebaText !== "") && holder.trim() === "";
  const f = rep.figures && "held" in rep.figures ? (rep.figures as Figures) : null;
  return (
    <Card title={t("accounts")} hint={t("accountsHint")}>
      <div className="flex flex-col gap-md" data-testid="rep-accounts">
        {rep.accounts.length ? (
          <ul className="divide-y divide-border">
            {rep.accounts.map((a) => {
              const fig = f?.accounts.find((x) => x.id === a.id);
              return (
                <li key={a.id} className="flex flex-wrap items-center justify-between gap-sm py-sm text-sm" data-testid="rep-account-row">
                  <span>
                    <span className="block font-medium text-foreground">
                      {bankName(a.bank)}
                      {a.nickname ? ` · ${a.nickname}` : ""}
                    </span>
                    <span className="block text-xs text-muted">
                      {t(`kind.${a.kind}`)} · {[a.receives ? t("receives") : null, a.pays ? t("pays") : null].filter(Boolean).join(" · ")}
                      {a.hasNumber ? ` · ${t("numberKept")}` : ""}
                    </span>
                  </span>
                  <span className="text-end text-xs text-muted">
                    {a.pays && fig ? (
                      <>
                        {t("canSend")} <Toman value={fig.canSendToday} />
                      </>
                    ) : null}
                    <button type="button" className="ms-sm text-danger underline" onClick={() => run(async () => (await tomanCall(`/toman/rep/accounts/${a.id}`, undefined, "DELETE"), await refresh()))}>
                      {t("stopUsing")}
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-muted">{t("noAccounts")}</p>
        )}
        {!adding ? (
          <button type="button" className={btn2Cls} data-testid="rep-account-add" onClick={() => setAdding(true)}>
            {t("addAccount")}
          </button>
        ) : (
        <div className="flex flex-col gap-sm border-t border-border pt-md">
          <Field label={t("bank")}>
            <select data-testid="rep-account-bank" className={inputCls} value={bank} onChange={(e) => setBank(e.target.value)}>
              {BANKS.map((b) => (
                <option key={b.code} value={b.code}>
                  {bankName(b.code)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("accountKind")}>
            <select data-testid="rep-account-kind" className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as "personal")}>
              <option value="personal">{t("kind.personal")}</option>
              <option value="business">{t("kind.business")}</option>
            </select>
          </Field>
          <label className="flex items-center gap-sm text-sm">
            <input type="checkbox" data-testid="rep-account-pays" checked={pays} onChange={(e) => setPays(e.target.checked)} /> {t("paysLong")}
          </label>
          <label className="flex items-center gap-sm text-sm">
            <input type="checkbox" data-testid="rep-account-receives" checked={receives} onChange={(e) => setReceives(e.target.checked)} /> {t("receivesLong")}
          </label>
          <Field label={t("nickname")}>
            <input className={inputCls} value={nickname} maxLength={40} onChange={(e) => setNickname(e.target.value)} />
          </Field>
          {receives ? (
            <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-md">
              <p className="text-xs text-muted">{t("numbersHint")}</p>
              <Field label={t("accountCard")}>
                <input inputMode="numeric" dir="ltr" data-testid="rep-account-card" className={inputCls} value={cardNo} maxLength={19} onChange={(e) => setCardNo(e.target.value)} />
              </Field>
              {cardBad ? <p className="text-xs text-danger">{t("badCard")}</p> : null}
              <Field label={t("accountSheba")}>
                <input dir="ltr" data-testid="rep-account-sheba" className={inputCls} value={shebaNo} maxLength={30} placeholder="IR…" onChange={(e) => setShebaNo(e.target.value)} />
              </Field>
              {shebaBad ? <p className="text-xs text-danger">{t("badSheba")}</p> : null}
              <Field label={t("accountHolder")}>
                <input dir="auto" data-testid="rep-account-holder" className={inputCls} value={holder} maxLength={100} onChange={(e) => setHolder(e.target.value)} />
              </Field>
            </div>
          ) : null}
          <button
            type="button"
            className={btn2Cls}
            data-testid="rep-account-save"
            disabled={busy || (!pays && !receives) || cardBad || shebaBad || needHolder}
            onClick={() =>
              run(async () => {
                const numbers =
                  receives && (cardDigits || shebaText)
                    ? { ...(cardDigits ? { card: cardDigits } : {}), ...(shebaText ? { sheba: shebaText } : {}), holder: holder.trim() }
                    : {};
                await tomanCall("/toman/rep/accounts", { bank, kind, pays, receives, hasCard: true, nickname: nickname.trim(), ...numbers });
                setCardNo("");
                setShebaNo("");
                setHolder("");
                setNickname("");
                setAdding(false);
                await refresh();
              })
            }
          >
            {t("saveAccount")}
          </button>
        </div>
        )}
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

function OwnToman({ rep }: { rep: MyRep }) {
  const t = useTranslations("toman.rep");
  const refresh = useRefresh();
  const { busy, error, run } = useRun();
  const [amount, setAmount] = useState("");
  const current = BigInt(rep.representative.ownOffer);
  const typed = amount.trim() === "" ? null : amount.trim() === "0" ? "0" : parseTomanInput(amount);
  return (
    <Card title={t("ownTitle")} hint={t("ownHint")}>
      <div className="flex flex-col gap-sm">
        <p className="text-sm">{current > 0n ? <>{t("ownOn")} <Toman value={current} /></> : t("ownOff")}</p>
        <input inputMode="numeric" dir="ltr" data-testid="rep-own-offer" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={t("ownUpTo")} placeholder={t("ownUpTo")} />
        <div className="flex gap-sm">
          <button type="button" className={btn2Cls} data-testid="rep-own-save" disabled={busy || typed === null} onClick={() => run(async () => (await tomanCall("/toman/rep/self", { ownOffer: typed }), setAmount(""), await refresh()))}>
            {t("ownSave")}
          </button>
          {current > 0n ? (
            <button type="button" className={btn2Cls} disabled={busy} onClick={() => run(async () => (await tomanCall("/toman/rep/self", { ownOffer: "0" }), await refresh()))}>
              {t("ownStop")}
            </button>
          ) : null}
        </div>
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

function MyQr({ rep }: { rep: MyRep }) {
  const t = useTranslations("toman.rep");
  const code = useRepCode(true);
  const sarraf = rep.representative.sarraf.name ?? rep.representative.sarraf.handle ?? "";
  return (
    <Card title={t("qrTitle")} hint={t("qrHint")}>
      {code.data ? (
        <div className="flex flex-col items-center gap-md print:gap-sm" data-testid="rep-qr" data-code={code.data.code}>
          <QrCode value={sellLink(code.data.code)} size={220} />
          <p className="text-center text-sm font-semibold text-foreground" dir="auto">
            {t("qrCaption", { sarraf })}
          </p>
          <button type="button" className={`${btn2Cls} print:hidden`} data-testid="rep-print" onClick={() => window.print()}>
            {t("print")}
          </button>
        </div>
      ) : (
        <p className="text-sm text-muted">…</p>
      )}
    </Card>
  );
}

export default function RepresentativePage() {
  const t = useTranslations("toman.rep");
  const { address } = useAccount();
  const rep = useMyRep();
  if (rep.isError) return <Msg>{t("notRep")}</Msg>;
  if (!rep.data || !address) return <p className="text-sm text-muted">…</p>;
  const sarraf = rep.data.representative.sarraf;
  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
      <p className="text-sm text-muted" dir="auto">
        {t(rep.data.representative.kind === "branch" ? "branchOf" : "shopOf", { sarraf: sarraf.name ?? (sarraf.handle ? `@${sarraf.handle}` : "—") })}
      </p>
      <OpenSwitch rep={rep.data} />
      <PosRisks rep={rep.data} />
      <AwaitingAnswers showMine />
      <Requests />
      <RepOrders />
      <RepPurchases />
      <Balance rep={rep.data} me={address as Hex} />
      <RepSettle rep={rep.data} me={address as Hex} />
      <Accounts rep={rep.data} />
      <OwnToman rep={rep.data} />
      <MyQr rep={rep.data} />
    </div>
  );
}
