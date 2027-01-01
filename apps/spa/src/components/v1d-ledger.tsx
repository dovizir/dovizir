"use client";

import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { useState } from "react";
import Link from "next/link";
import { HelpLink } from "@/components/help/help-link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { parseUnits } from "viem";
import { Card, Row, TxStatus, Msg, inputCls, btnCls } from "./v1d-ui";
import { tankAbi } from "@dovizir/sdk";
import type { NewSarrafInput } from "@/lib/v1d/new-sarraf";
import { costTreasuryAbi, erc20Abi, guardAbi, iouAbi, memberAbi, paymasterAbi, poolAbi, registryAbi, trancheIdOf } from "@/lib/v1d/abi";
import { DepositCostSummary } from "@/components/desk/issuance-fee";
import { fmt6, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { useTank } from "@/lib/tank/use-tank";
import { hasCap, pendingFloorRise } from "@/lib/v1d/desk-math";
import { CertNotice } from "@/components/desk/cert-notice";
import { MIN_REFILL } from "@/lib/v1d/issuance-fee";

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
      const [certified, supply, held, lastDeposit, cap, twab, floor, last, usdt, lowStreak, accepting, block, certifiedFloor, exit, scheduled, raisedAt, suspendedFrom, approvedAt, approvalEnds, tank, gas, perOp, minBacking] = await Promise.all([
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [me] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "backingOf", args: [me] }),
        pc!.readContract({ address: a.iouToken, abi: iouAbi, functionName: "balanceOf", args: [me, trancheIdOf(me)] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "lastDepositAt", args: [me] }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "sarrafCapOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "twabOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "floor" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "lastEvaluatedAt", args: [me] }),
        pc!.readContract({ address: a.usdt, abi: erc20Abi, functionName: "balanceOf", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "lowStreak", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isAccepting", args: [me] }),
        pc!.getBlock(),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "certifiedFloor" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "exitThreshold" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "scheduledFloor" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "floorRaisedAt" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "suspendedFrom", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "businessApprovedAt", args: [me] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "approvalEndsAt", args: [me] }),
        pc!.readContract({ address: a.paymaster, abi: tankAbi, functionName: "tankOf", args: [me] }),
        pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "newSarrafGas" }),
        pc!.readContract({ address: a.paymaster, abi: paymasterAbi, functionName: "maxCostPerOp" }),
        pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "MIN_NEW_SARRAF_BACKING" }),
      ]);
      // The redeem lock is judged on chain time (a warped dev chain runs ahead).
      const now = Math.max(Math.floor(Date.now() / 1000), Number(block.timestamp));
      const suspendedAt = Number(suspendedFrom);
      const suspended = suspendedAt !== 0 && Number(block.timestamp) >= suspendedAt;
      // `entry`: what evaluate() needs of a newcomer. `live`: SarrafRegistry.isLive.
      const pendingFloor = pendingFloorRise(scheduled, Number(raisedAt), certified, Number(block.timestamp));
      const live = certified && !suspended && supply >= exit;
      // Business approval: in force now, and when a withdrawal ends it (0 = never).
      const endsAt = Number(approvalEnds);
      const approved = approvedAt !== 0n && (endsAt === 0 || Number(block.timestamp) < endsAt);
      const newcomer: NewSarrafInput = { live, suspended, backing: supply, minBacking, tank, gas, perOp };
      return { approved, approvalEndsAt: approved ? endsAt : 0, newcomer, chainNow: Number(block.timestamp), certified, supply, held, lastDepositAt: Number(lastDeposit), now, cap, twab, floor, entry: floor, certifiedFloor, exit, live, suspendedAt, suspended, pendingFloor, last: Number(last), usdt, lowStreak: Number(lowStreak), accepting };
    },
  });
}

export function LedgerPanel() {
  const t = useTranslations("v1d");
  const te = useTranslations("v1ef");
  const tc = useTranslations("cert");
  const s = useSarrafState().data;
  if (!s) return null;
  const withCustomers = s.supply > s.held ? s.supply - s.held : 0n;
  const room = s.cap > s.supply ? s.cap - s.supply : 0n;
  return (
    <>
      {s.certified ? <CertNotice /> : null /* SignupPanel, above, shows it otherwise */}
      <Card title={t("ledgerTitle")} hint={t("ledgerHint")} help={<HelpLink audience="desk" article="backing" />}>
        <Row label={t("yourHawala")} value={<span data-testid="desk-held">{fmt6(s.held)} USDT</span>} />
        <Row label={t("withCustomers")} value={<span data-testid="desk-with-customers">{fmt6(withCustomers)} USDT</span>} />
        <Row label={t("totalHawala")} value={`${fmt6(s.supply)} USDT`} />
        {hasCap(s.cap) ? (
          <>
            <Row label={t("sarrafCap")} value={`${fmt6(s.cap)} USDT`} />
            <Row label={t("capRoom")} value={`${fmt6(room)} USDT`} />
          </>
        ) : null}
        <Row label={t("certStatus")} value={s.certified ? t("certified") : t("notCertified")} />
        {s.certified ? (
          <>
            <Row label={tc("min")} value={`${fmt6(s.certifiedFloor)} USDT`} />
            <Row label={tc("keep")} value={<span data-testid="desk-keep">{fmt6(s.exit)} USDT</span>} />
            <Row label={te("lowStreak")} value={`${s.lowStreak} / 3`} />
            <p className={`mt-xs text-xs ${s.lowStreak > 0 ? "text-danger" : "text-muted"}`}>{te("lowStreakHint")}</p>
          </>
        ) : null}
      </Card>
      {/* Before certification the same form sits in SignupPanel, with the gas warning. */}
      {s.certified ? (
        <div id="become">
          <Card title={t("addTitle")} hint={t("addHint")}>
            <DepositForm />
          </Card>
        </div>
      ) : null}
    </>
  );
}

/** USDT in, the same amount of hawala into the desk's own account. */
function DepositForm({ blocked = false }: { blocked?: boolean }) {
  const t = useTranslations("v1d");
  const a = useV1();
  const qc = useQueryClient();
  const { address } = useAccount();
  const s = useSarrafState().data;
  const dep = useTx();
  const pc = usePublicClient();
  const [amt, setAmt] = useState("");
  let amount = 0n;
  try {
    amount = amt ? parseUnits(amt, 6) : 0n;
  } catch {
    /* invalid */
  }
  // Without recovery words the deposit that would reach 1,000 is refused.
  const selfBlocked = useRecipientBlocked(address, amount);
  if (!s) return null;

  return (
    <>
      {selfBlocked && (
        <div className="mt-md">
          <RecipientBlockedNote self href="/desk/account-recovery" />
        </div>
      )}
      <div className="mt-md flex flex-wrap items-center gap-sm">
        <input dir="ltr" inputMode="decimal" className={`${inputCls} max-w-[12rem]`} placeholder="0.00" data-testid="desk-deposit-amount" value={amt} onChange={(e) => setAmt(e.target.value)} />
        <span className="text-xs text-muted">{t("usdtBalance")}: <span dir="ltr">{fmt6(s.usdt)}</span></span>
        <button
          className={btnCls}
          disabled={amount === 0n || amount > s.usdt || blocked || selfBlocked || dep.state.status === "pending"}
          onClick={async () => {
            const h = await dep.send({ address: a.usdt, abi: erc20Abi, functionName: "approve", args: [a.reservePool, amount] });
            if (!h) return;
            const done = await dep.send({ address: a.reservePool, abi: poolAbi, functionName: "deposit", args: [amount] });
            setAmt("");
            // The charge's gas share goes on to the desk's network-fee balance
            // by itself. A separate step: if it fails, the deposit stands and
            // the button on the deposit-charge card does it later.
            if (done && BigInt(a.costTreasury) !== 0n) {
              const credit = await pc!
                .readContract({ address: a.costTreasury, abi: costTreasuryAbi, functionName: "gasCredit", args: [address!] })
                .catch(() => 0n);
              if (credit >= MIN_REFILL) {
                await dep.send({ address: a.costTreasury, abi: costTreasuryAbi, functionName: "refill", args: [address!] });
              }
            }
            for (const k of ["v1d-sarraf", "v1g2-onhand", "v1g2-activity", "cost-treasury", "tank"]) qc.invalidateQueries({ queryKey: [k] });
          }}
        >
          {t("depositBacking")}
        </button>
      </div>
      <DepositCostSummary amount={amount} />
      <TxStatus state={dep.state} />
    </>
  );
}

/** Opt in to receiving other desks' customers (ReservePool.migrate). */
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

/** Pre-certification: deposit, watch the 7-day average, then evaluate. */
export function SignupPanel() {
  const t = useTranslations("v1d");
  const a = useV1();
  const qc = useQueryClient();
  const s = useSarrafState().data;
  const ev = useTx();
  const tn = useTranslations("newSarraf");
  const tb = useTranslations("business");
  const tank = useTank(useAccount().address).data;
  if (!s || s.certified) return null;

  const pct = s.entry > 0n ? Math.min(100, Number((s.twab * 10000n) / s.entry) / 100) : 0;
  const cooldownLeft = s.last ? s.last + 86400 - Math.floor(Date.now() / 1000) : 0;
  const done = () => qc.invalidateQueries({ queryKey: ["v1d-sarraf"] });
  // Before certification the desk's own network-fee balance pays: hold the
  // deposit button while it is empty.
  const noFuel = tank?.level === "empty";

  return (
    <div id="become">
    <Card title={t("becomeTitle")} hint={t("becomeHint")} help={<HelpLink audience="desk" article="backing" />}>
      <Msg>{t("noGasNote")}</Msg>
      <div className="mt-sm">
        <CertNotice />
      </div>
      {noFuel ? (
        <div className="mt-sm" data-testid="desk-low-gas">
          <Msg tone="danger">{t("lowGasWarning")}</Msg>
        </div>
      ) : null}
      <DepositForm blocked={noFuel} />

      <div className="mt-lg">
        <Row label={t("twabNow")} value={`${fmt6(s.twab)} / ${fmt6(s.entry)} USDT`} />
        <div className="mt-xs h-2 w-full overflow-hidden rounded-pill bg-surface-alt">
          <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-xs text-xs text-muted">{t("twabExplain")}</p>
        <div className="mt-md">
          <button
            className={btnCls}
            disabled={s.twab < s.entry || !s.approved || s.approvalEndsAt > 0 || cooldownLeft > 0 || ev.state.status === "pending"}
            onClick={async () => {
              await ev.send({ address: a.sarrafRegistry, abi: registryAbi, functionName: "evaluate" });
              done();
            }}
          >
            {t("evaluate")}
          </button>
          {s.twab < s.entry ? <p className="mt-xs text-xs text-muted">{t("notYetEligible")}</p> : null}
          {!s.approved ? (
            <>
              <p className="mt-xs text-xs text-muted" data-testid="desk-not-approved">{tn("notApproved")}</p>
              <Link href="/desk/members#business" className="tap-link text-xs font-semibold text-primary" data-testid="desk-give-business">{tb("link")}</Link>
            </>
          ) : null}
          {cooldownLeft > 0 ? <p className="mt-xs text-xs text-muted">{t("evalCooldown")}</p> : null}
          <TxStatus state={ev.state} />
        </div>
      </div>
    </Card>
    </div>
  );
}
