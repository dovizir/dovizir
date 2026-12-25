"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { Card, Row, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "./v1d-ui";
import { guardAbi, poolAbi, registryAbi } from "@/lib/v1d/abi";
import { fmt6, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { formatUsdt, parseUsdt, withdrawExcessQuote } from "@/lib/v1d/desk-math";

/** 24h, ReservePool.WITHDRAW_LOCK (a constant, so not read from chain). */
const WITHDRAW_LOCK_S = 24 * 3600;

/**
 * Audit D-A: return backing above outstanding to the depositor. The contract
 * enforces every rule (never below outstanding, certified stays >= floor,
 * 24h after the last deposit, not while paused); this panel previews them.
 */
export function WithdrawExcessPanel() {
  const t = useTranslations("v1wx");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const tx = useTx();
  const [amt, setAmt] = useState("");

  const q = useQuery({
    queryKey: ["v1wx", address],
    enabled: !!address && !!pc,
    refetchInterval: 15_000,
    queryFn: async () => {
      const me = address!;
      const [backing, outstanding, withdrawable, certified, lastDepositAt, paused] = await Promise.all([
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "backingOf", args: [me] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "outstandingOf", args: [me] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "withdrawableExcessOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [me] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "lastDepositAt", args: [me] }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "paused" }),
      ]);
      return { backing, outstanding, withdrawable, certified, lastDepositAt: Number(lastDepositAt), paused };
    },
  });

  const s = q.data;
  if (!s) return null;
  const excess = s.backing > s.outstanding ? s.backing - s.outstanding : 0n;
  if (excess === 0n) return null; // nothing above outstanding: nothing to offer

  const amount = parseUsdt(amt);
  const quote = withdrawExcessQuote(amount);
  const locked = s.lastDepositAt > 0 && s.lastDepositAt + WITHDRAW_LOCK_S > Math.floor(Date.now() / 1000);
  const tooMuch = amount > s.withdrawable;
  const done = () => {
    qc.invalidateQueries({ queryKey: ["v1wx"] });
    qc.invalidateQueries({ queryKey: ["v1d-sarraf"] });
  };

  return (
    <Card title={t("title")} hint={t("hint")}>
      <Row label={t("excess")} value={`${fmt6(excess)} USDT`} />
      <Row label={t("available")} value={`${fmt6(s.withdrawable)} USDT`} />
      {s.certified && s.withdrawable < excess ? <p className="mt-xs text-xs text-muted">{t("certifiedLimit")}</p> : null}
      {locked ? <p className="mt-xs text-xs text-muted">{t("locked")}</p> : null}
      {s.paused ? <div className="mt-sm"><Msg tone="danger">{t("paused")}</Msg></div> : null}

      <label className="mt-md block text-xs text-muted" htmlFor="v1wx-amount">{t("amount")}</label>
      <div className="mt-xs flex flex-wrap items-center gap-sm">
        <input
          id="v1wx-amount"
          dir="ltr"
          inputMode="decimal"
          className={`${inputCls} max-w-[12rem]`}
          placeholder="0.00"
          value={amt}
          onChange={(e) => setAmt(e.target.value)}
        />
        <button
          type="button"
          className={btn2Cls}
          disabled={s.withdrawable === 0n}
          onClick={() => setAmt(formatUsdt(s.withdrawable))}
        >
          {t("max")}
        </button>
      </div>
      {amount > 0n ? (
        <div className="mt-sm" data-testid="v1wx-preview">
          <Row label={t("fee")} value={`${formatUsdt(quote.fee)} USDT`} />
          <Row label={t("net")} value={`${formatUsdt(quote.net)} USDT`} />
        </div>
      ) : null}
      {tooMuch ? <p className="mt-xs text-xs text-danger">{t("tooMuch")}</p> : null}

      <div className="mt-md">
        <button
          className={btnCls}
          disabled={amount === 0n || tooMuch || s.paused || tx.state.status === "pending"}
          onClick={async () => {
            const h = await tx.send({ address: a.reservePool, abi: poolAbi, functionName: "withdrawExcess", args: [amount] });
            if (h) setAmt("");
            done();
          }}
        >
          {t("submit")}
        </button>
        <TxStatus state={tx.state} />
      </div>
    </Card>
  );
}
