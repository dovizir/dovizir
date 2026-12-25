"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { parseUnits } from "viem";
import { Card, Row, TxStatus, Msg, inputCls, btnCls } from "./v1d-ui";
import { erc20Abi, guardAbi, poolAbi, registryAbi } from "@/lib/v1d/abi";
import { fmt6, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { getChain } from "@dovizir/sdk";

export function useSarrafState() {
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  return useQuery({
    queryKey: ["v1d-sarraf", address],
    enabled: !!address && !!pc,
    refetchInterval: 15_000,
    queryFn: async () => {
      const me = address!;
      const [certified, backing, outstanding, cap, twab, floor, last, usdt, lowStreak, accepting] = await Promise.all([
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [me] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "backingOf", args: [me] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "outstandingOf", args: [me] }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "sarrafCapOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "twabOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "floor" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "lastEvaluatedAt", args: [me] }),
        pc!.readContract({ address: a.usdt, abi: erc20Abi, functionName: "balanceOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "lowStreak", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isAccepting", args: [me] }),
      ]);
      return { certified, backing, outstanding, cap, twab, floor, last: Number(last), usdt, lowStreak: Number(lowStreak), accepting };
    },
  });
}

export function LedgerPanel() {
  const t = useTranslations("v1d");
  const te = useTranslations("v1ef");
  const s = useSarrafState().data;
  if (!s) return null;
  const headroom = s.cap > s.outstanding ? s.cap - s.outstanding : 0n;
  return (
    <Card title={t("ledgerTitle")} hint={t("ledgerHint")}>
      <Row label={t("backing")} value={`${fmt6(s.backing)} USDT`} />
      <Row label={t("outstanding")} value={`${fmt6(s.outstanding)} USDT`} />
      <Row label={t("sarrafCap")} value={`${fmt6(s.cap)} USDT`} />
      <Row label={t("headroom")} value={`${fmt6(headroom)} USDT`} />
      <Row label={t("certStatus")} value={s.certified ? t("certified") : t("notCertified")} />
      {s.certified ? (
        <>
          <Row label={te("lowStreak")} value={`${s.lowStreak} / 3`} />
          <p className={`mt-xs text-xs ${s.lowStreak > 0 ? "text-danger" : "text-muted"}`}>{te("lowStreakHint")}</p>
        </>
      ) : null}
    </Card>
  );
}

/** Audit D-B: opt in to receiving members of decertified desks (migrate). */
export function AcceptingPanel() {
  const t = useTranslations("v1ef");
  const a = useV1();
  const qc = useQueryClient();
  const s = useSarrafState().data;
  const tx = useTx();
  if (!s || !s.certified) return null;
  return (
    <Card title={t("acceptTitle")} hint={t("acceptHint")}>
      <Row label={t("acceptTitle")} value={s.accepting ? t("accepting") : t("notAccepting")} />
      <div className="mt-sm">
        <button
          className={btnCls}
          disabled={tx.state.status === "pending"}
          onClick={async () => {
            await tx.send({ address: a.sarrafRegistry, abi: registryAbi, functionName: "setAccepting", args: [!s.accepting] });
            qc.invalidateQueries({ queryKey: ["v1d-sarraf"] });
          }}
        >
          {s.accepting ? t("acceptOff") : t("acceptOn")}
        </button>
        <TxStatus state={tx.state} />
      </div>
    </Card>
  );
}

/** Pre-certification: deposit backing, watch the 7-day average, then evaluate. */
export function SignupPanel() {
  const t = useTranslations("v1d");
  const a = useV1();
  const qc = useQueryClient();
  const s = useSarrafState().data;
  const dep = useTx();
  const ev = useTx();
  const [amt, setAmt] = useState("");
  if (!s || s.certified) return null;

  let amount = 0n;
  try {
    amount = amt ? parseUnits(amt, 6) : 0n;
  } catch {
    /* invalid */
  }
  const pct = s.floor > 0n ? Math.min(100, Number((s.twab * 10000n) / s.floor) / 100) : 0;
  const cooldownLeft = s.last ? s.last + 86400 - Math.floor(Date.now() / 1000) : 0;
  const done = () => qc.invalidateQueries({ queryKey: ["v1d-sarraf"] });

  return (
    <Card title={t("becomeTitle")} hint={t("becomeHint")}>
      <Msg>{t("noGasNote", { coin: getChain().nativeCurrency.symbol })}</Msg>
      <div className="mt-md flex flex-wrap items-center gap-sm">
        <input dir="ltr" inputMode="decimal" className={`${inputCls} max-w-[12rem]`} placeholder="0.00" value={amt} onChange={(e) => setAmt(e.target.value)} />
        <span className="text-xs text-muted">{t("usdtBalance")}: <span dir="ltr">{fmt6(s.usdt)}</span></span>
        <button
          className={btnCls}
          disabled={amount === 0n || amount > s.usdt || dep.state.status === "pending"}
          onClick={async () => {
            const h = await dep.send({ address: a.usdt, abi: erc20Abi, functionName: "approve", args: [a.reservePool, amount] });
            if (!h) return;
            await dep.send({ address: a.reservePool, abi: poolAbi, functionName: "deposit", args: [amount] });
            setAmt("");
            done();
          }}
        >
          {t("depositBacking")}
        </button>
      </div>
      <TxStatus state={dep.state} />

      <div className="mt-lg">
        <Row label={t("twabNow")} value={`${fmt6(s.twab)} / ${fmt6(s.floor)} USDT`} />
        <div className="mt-xs h-2 w-full overflow-hidden rounded-pill bg-surface-alt">
          <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-xs text-xs text-muted">{t("twabExplain")}</p>
        <div className="mt-md">
          <button
            className={btnCls}
            disabled={s.twab < s.floor || cooldownLeft > 0 || ev.state.status === "pending"}
            onClick={async () => {
              await ev.send({ address: a.sarrafRegistry, abi: registryAbi, functionName: "evaluate" });
              done();
            }}
          >
            {t("evaluate")}
          </button>
          {s.twab < s.floor ? <p className="mt-xs text-xs text-muted">{t("notYetEligible")}</p> : null}
          {cooldownLeft > 0 ? <p className="mt-xs text-xs text-muted">{t("evalCooldown")}</p> : null}
          <TxStatus state={ev.state} />
        </div>
      </div>
    </Card>
  );
}
