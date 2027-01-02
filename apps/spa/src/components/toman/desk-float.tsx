"use client";

/**
 * On the sarraf's desk, per representative: the hawala set aside for flow 2
 * (set more aside from the sarraf's own hawala, take back what no customer
 * holds), asking for toman back above the working amount, and the toman a
 * representative says it sent, to confirm against the bank.
 */
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, useReadContract } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { iouTokenAbi, parseIou, tomanDealData, tomanEscrowAbi, TOMAN_KIND_FLOAT } from "@dovizir/sdk";
import { Field, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { Toman, Usdt, useTomanErrorText } from "@/components/toman/ui";
import { BeforeFunding } from "@/components/toman/answer";
import { HandoverToConfirm } from "@/components/toman/rep-settle";
import { parseTomanInput } from "@/lib/fiat-amount";
import { useAddresses } from "@/lib/hooks";
import { useTx } from "@/lib/v1d/use-v1d";
import { tomanCall, useFloat, useHandovers, type Figures, type SarrafRep } from "@/lib/toman/api";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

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

const usdtOf = (s: string): bigint => {
  try {
    return s.trim() ? parseIou(s.trim()) : 0n;
  } catch {
    return 0n;
  }
};

export function DeskFloat({ r }: { r: SarrafRep }) {
  const t = useTranslations("toman.dfloat");
  const locale = useLocale();
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const float = useFloat(r.representative);
  const handovers = useHandovers();
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [add, setAdd] = useState("");
  const [take, setTake] = useState("");
  const [ask, setAsk] = useState("");
  const f = r.figures && "held" in r.figures ? (r.figures as Figures) : null;
  const own = address ? BigInt(address) : 0n;
  // The sarraf's own tranche, read directly (the member balance hook lists tranches by the sarrafs it knows).
  const ownBalance = useReadContract({
    address: addresses.iouToken,
    abi: iouTokenAbi,
    functionName: "balanceOf",
    args: address ? [address, own] : undefined,
    query: { enabled: !!address, refetchInterval: 8_000 },
  });
  const mine = (ownBalance.data as bigint | undefined) ?? 0n;
  const ownFloat = float.data?.tranches?.find((x) => BigInt(x.trancheId) === own);
  const free = ownFloat ? BigInt(ownFloat.usdt) - BigInt(ownFloat.promised) : 0n;
  const addV = usdtOf(add);
  const takeV = usdtOf(take);
  const askT = ask.trim() ? parseTomanInput(ask) : undefined;
  const pending = tx.state.status === "pending";
  const toConfirm = (handovers.data?.handovers ?? []).filter((h) => h.role === "receiver" && h.fromAddress?.toLowerCase() === r.representative.toLowerCase());

  async function setAside() {
    if (!address) return;
    const hash = await tx.send({
      address: addresses.iouToken,
      abi: iouTokenAbi,
      functionName: "safeTransferFrom",
      args: [address, TOMAN_ESCROW_ADDRESS, own, addV, tomanDealData(TOMAN_KIND_FLOAT, r.representative, 0n, [])],
    });
    if (hash) await tomanCall(`/toman/reps/${r.representative}/float/sync`, { txHash: hash });
    setAdd("");
  }
  async function takeBack() {
    const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "withdrawFloat", args: [r.representative as Hex, own, takeV] });
    if (hash) setTake("");
  }

  return (
    <div className="flex flex-col gap-sm rounded-md border border-border p-md" data-testid="reps-float">
      <p className="text-sm font-semibold text-foreground">{t("title")}</p>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="text-muted">{t("setAside")}</span>
        {float.data ? <span data-testid="reps-float-usdt" data-usdt={float.data.usdt}><Usdt value={float.data.usdt} /></span> : "—"}
      </p>
      <p className="flex flex-wrap justify-between gap-sm text-xs">
        <span className="text-muted">{t("held")}</span>
        {float.data ? <Usdt value={float.data.promised} /> : "—"}
      </p>
      <p className="text-xs text-muted">{t("hint")}</p>
      <BeforeFunding owner />
      <Field label={t("add")}>
        <div className="flex gap-sm">
          <input inputMode="decimal" dir="ltr" className={inputCls} data-testid="reps-float-add" value={add} onChange={(e) => setAdd(e.target.value)} />
          <button type="button" className={btnCls} data-testid="reps-float-add-go" disabled={busy || pending || addV <= 0n || addV > mine} onClick={() => run(setAside)}>
            {t("addGo")}
          </button>
        </div>
      </Field>
      <p className="text-xs text-muted">
        {t("yours")} <Usdt value={mine} />
      </p>
      <Field label={t("take")}>
        <div className="flex gap-sm">
          <input inputMode="decimal" dir="ltr" className={inputCls} data-testid="reps-float-take" value={take} onChange={(e) => setTake(e.target.value)} />
          <button type="button" className={btn2Cls} data-testid="reps-float-take-go" disabled={busy || pending || takeV <= 0n || takeV > free} onClick={() => run(takeBack)}>
            {t("takeGo")}
          </button>
        </div>
      </Field>
      {tx.state.status === "error" || pending ? <TxStatus state={tx.state} /> : null}

      <p className="mt-sm text-sm font-semibold text-foreground">{t("settleTitle")}</p>
      {f?.settle ? (
        <div className="flex flex-col gap-xs text-xs" data-testid="reps-settle" data-state={f.settle.state}>
          <p>
            {t("asked")} <Toman value={f.settle.amount} testId="reps-settle-asked" /> · {t("by")} {new Date(f.settle.due * 1000).toLocaleString(locale)}
          </p>
          <p>
            {t("progress")} <Toman value={f.settle.progress} /> · {t("confirmed")} <Toman value={f.settle.confirmed} testId="reps-settle-confirmed" />
          </p>
          <p className={f.settle.state === "overdue" ? "text-danger" : "text-muted"}>{t(`state.${f.settle.state}`)}</p>
        </div>
      ) : (
        <p className="text-xs text-muted">
          {t("ready")} {f ? <Toman value={f.readyToPay} /> : "—"}
        </p>
      )}
      <div className="flex gap-sm">
        <input inputMode="numeric" dir="ltr" className={inputCls} data-testid="reps-settle-amount" value={ask} onChange={(e) => setAsk(e.target.value)} placeholder={t("allReady")} aria-label={t("askAmount")} />
        <button
          type="button"
          className={btn2Cls}
          data-testid="reps-settle-ask"
          disabled={busy || askT === null || !f || BigInt(f.readyToPay) <= 0n}
          onClick={() => run(() => tomanCall(`/toman/reps/${r.representative}/settle`, askT ? { amount: askT } : {}))}
        >
          {t("ask")}
        </button>
      </div>
      {toConfirm.length ? (
        <>
          <p className="mt-sm text-sm font-semibold text-foreground">{t("toConfirm")}</p>
          <ul className="divide-y divide-border">
            {toConfirm.map((h) => (
              <HandoverToConfirm key={h.id} h={h} />
            ))}
          </ul>
        </>
      ) : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}
