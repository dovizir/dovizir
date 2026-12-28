"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { formatUnits, parseUnits, type Address } from "viem";
import { getChain } from "@dovizir/sdk";
import { btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import {
  approveTron,
  BRIDGE_URL,
  connectTron,
  quoteTron,
  sendTron,
  TRACK_URL,
  tronBalances,
  TronError,
  type TronQuote,
  type TronWeb,
} from "@/lib/tank/tron";

const ltr = (s: string) => `⁦${s}⁩`;
const six = (v: bigint) => formatUnits(v, 6);
/** Whole TRX, rounded up: what to keep in the wallet. */
const trxUp = (sun: bigint) => String((sun + 999_999n) / 1_000_000n);

type Wallet = { tron: TronWeb; owner: string; usdt: bigint; trx: bigint };

/**
 * "Add from Tron": USDT on Tron to this desk's Celo account over Tether's
 * bridge, signed in the sarraf's own Tron wallet, every fee shown first. The
 * route exists only between the mainnets, so it is offered on Celo only; the
 * fallback is the address and the official bridge.
 */
export function AddFromTron({ account }: { account: Address }) {
  const t = useTranslations("tank");
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<TronQuote | null>(null);
  const [step, setStep] = useState<"idle" | "busy" | "approving" | "sending">("idle");
  const [txid, setTxid] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  // The route moves REAL money between the two mainnets. A test or demo chain
  // can never receive it, so nothing here may offer a wallet, an address or a
  // bridge link: only the note.
  if (getChain().id !== 42220) {
    return (
      <p className="mt-lg border-t border-border pt-md text-xs text-muted" data-testid="tron-off">
        {t("tronOff")}
      </p>
    );
  }

  const fail = (e: unknown) => {
    if (e instanceof TronError) {
      if (e.code === "over-limit") return setError(t("tronMax", { amount: ltr(six((e as TronError & { max: bigint }).max)) }));
      return setError(t(e.code === "no-wallet" ? "tronNoWallet" : e.code === "wrong-network" ? "tronWrongNet" : "tronFailed"));
    }
    setError(t("tronFailed"));
  };

  async function connect() {
    setError("");
    setStep("busy");
    try {
      const { tron, owner } = await connectTron();
      setWallet({ tron, owner, ...(await tronBalances(tron, owner)) });
    } catch (e) {
      fail(e);
    }
    setStep("idle");
  }

  let value = 0n;
  try {
    value = amount ? parseUnits(amount, 6) : 0n;
  } catch {
    /* half-typed */
  }
  const short = !!wallet && !!quote && (quote.amount > wallet.usdt || quote.nativeFee + quote.networkFee > wallet.trx);

  async function review() {
    setError("");
    setTxid("");
    setStep("busy");
    try {
      setQuote(await quoteTron(wallet!.tron, wallet!.owner, account, value));
    } catch (e) {
      setQuote(null);
      fail(e);
    }
    setStep("idle");
  }

  async function send() {
    setError("");
    try {
      setStep("approving");
      await approveTron(wallet!.tron, wallet!.owner, quote!.amount);
      setStep("sending");
      // The delivery fee can move while the approval confirms: quote again and
      // send exactly what was shown, or show the new figures.
      const fresh = await quoteTron(wallet!.tron, wallet!.owner, account, quote!.amount);
      if (fresh.nativeFee > quote!.nativeFee || fresh.received < quote!.received) {
        setQuote(fresh);
        setStep("idle");
        return;
      }
      setTxid(await sendTron(wallet!.tron, wallet!.owner, account, quote!));
      setQuote(null);
    } catch (e) {
      fail(e);
    }
    setStep("idle");
  }

  const busy = step !== "idle";
  return (
    <details className="mt-lg border-t border-border pt-md" data-testid="tron-add">
      <summary className="cursor-pointer text-sm font-semibold text-foreground">{t("tronTitle")}</summary>
      <p className="mt-xs text-xs text-muted">{t("tronHint")}</p>

      {!wallet ? (
        <button type="button" className={`${btn2Cls} mt-sm w-full`} disabled={busy} onClick={connect}>
          {t("tronConnect")}
        </button>
      ) : (
        <div className="mt-sm">
          <p className="text-xs text-muted">{t("tronBalance", { usdt: ltr(six(wallet.usdt)), trx: ltr(six(wallet.trx)) })}</p>
          <label className="mt-sm flex flex-col gap-xs">
            <span className="text-xs font-medium text-muted">{t("tronAmount")}</span>
            <input
              dir="ltr"
              inputMode="decimal"
              className={inputCls}
              data-testid="tron-amount"
              value={amount}
              onChange={(e) => {
                if (!/^\d*\.?\d{0,6}$/.test(e.target.value)) return;
                setAmount(e.target.value);
                setQuote(null);
              }}
            />
          </label>
          {!quote ? (
            <button type="button" className={`${btn2Cls} mt-sm w-full`} disabled={busy || value === 0n} onClick={review}>
              {t("tronReview")}
            </button>
          ) : (
            <div className="mt-sm rounded-md bg-surface-alt p-md text-xs text-foreground" data-testid="tron-quote">
              <p>{t("tronReceive", { amount: ltr(six(quote.received)) })}</p>
              <p className="mt-xs">{t("tronFee", { amount: ltr(six(quote.amount - quote.received)) })}</p>
              <p className="mt-xs">{t("tronMsgFee", { trx: ltr(six(quote.nativeFee)) })}</p>
              <p className="mt-xs">{t("tronEnergy", { trx: ltr(trxUp(quote.networkFee)) })}</p>
              <p className="mt-xs font-semibold">{t("tronTotal", { trx: ltr(trxUp(quote.nativeFee + quote.networkFee)) })}</p>
              <p className="mt-sm text-muted">{t("tronTo")}</p>
              <p dir="ltr" className="break-all font-mono">{account}</p>
              <p className="mt-sm text-muted">{t("tronSmallFirst")}</p>
              {short ? <p className="mt-sm text-danger">{t("tronNotEnough")}</p> : null}
              <button type="button" className={`${btnCls} mt-sm w-full`} disabled={busy || short} data-testid="tron-send" onClick={send}>
                {step === "approving" ? t("tronApproving") : step === "sending" ? t("tronSending") : t("tronSend")}
              </button>
            </div>
          )}
        </div>
      )}
      {error ? <p className="mt-sm text-xs text-danger">{error}</p> : null}
      {txid ? (
        <p className="mt-sm text-xs text-success" data-testid="tron-sent">
          {t("tronSent")}{" "}
          <a className="underline" href={`${TRACK_URL}${txid}`} target="_blank" rel="noreferrer">
            {t("tronTrack")}
          </a>
        </p>
      ) : null}

      <div className="mt-md rounded-md border border-border p-md" data-testid="tron-fallback">
        <p className="text-xs font-semibold text-foreground">{t("tronFallbackTitle")}</p>
        <p className="mt-xs text-xs text-muted">{t("tronFallback")}</p>
        <p dir="ltr" className="mt-xs break-all font-mono text-xs text-foreground">{account}</p>
        <div className="mt-sm flex flex-wrap items-center gap-md">
          <button
            type="button"
            className={btn2Cls}
            onClick={() => void navigator.clipboard.writeText(account).then(() => setCopied(true)).catch(() => undefined)}
          >
            {copied ? t("copied") : t("copy")}
          </button>
          <a className="text-xs font-medium text-primary underline" href={BRIDGE_URL} target="_blank" rel="noreferrer">
            {t("tronBridgeLink")}
          </a>
        </div>
      </div>
    </details>
  );
}
