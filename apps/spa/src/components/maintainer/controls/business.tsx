"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient, useReadContract } from "wagmi";
import { parseEther, type Hex } from "viem";
import { Card, Field, Msg, Row, inputCls } from "@/components/v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { memberAbi, registryAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { indexer, indexerAdmin } from "@/lib/indexer";
import { recheckDue } from "@/lib/v1d/new-sarraf";
import { ConfirmAction } from "./confirm";
import { SUSPEND_NOTICE_S, coinInput, factsOf, isZero, lastFour, sameAddress, usable, type Check } from "./rules";
import { Address, COIN, addr, coins, useChainNow, useRole, useWhen, whoIs } from "./shared";

export function useBusinessApprover() {
  const a = useV1();
  return useReadContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "businessApprover" }).data;
}

/** Approve a checked business, renew the date, or withdraw the approval (the approver's wallet). */
function ApprovalForm({ can }: { can: boolean }) {
  const t = useTranslations("newSarraf");
  const ts = useTranslations("suspend");
  const tm = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const chainNow = useChainNow();
  const date = useFeeDate();
  const when = useWhen();
  const [who, setWho] = useState("");
  const [reason, setReason] = useState("");
  const ok = usable(who);
  const state = async (w: string) => {
    const read = (functionName: "businessApprovedAt" | "approvalEndsAt") =>
      pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName, args: [w as Hex] });
    const [at, ends, now] = await Promise.all([read("businessApprovedAt"), read("approvalEndsAt"), chainNow()]);
    const over = ends !== 0n && now >= Number(ends);
    return { at: over ? 0 : Number(at), ends: over ? 0 : Number(ends), now };
  };
  const q = useQuery({
    queryKey: ["business", who],
    enabled: ok && !!pc,
    refetchInterval: 10_000, // the reason comes from the indexer, a little later
    queryFn: async () => ({ ...(await state(who)), reason: await indexer.sarraf(who).then((r) => r.business?.reason).catch(() => undefined) }),
  });
  const s = ok ? q.data : undefined;
  const call = (functionName: string, args: readonly unknown[]) => ({ address: a.sarrafRegistry, abi: registryAbi, functionName, args });
  const done = () => { for (const k of ["business", "business-due"]) void qc.invalidateQueries({ queryKey: [k] }); };
  const toApprove = async (): Promise<Check> => {
    const c = await state(who);
    return { ok: true, facts: factsOf("approve", who, c.at, c.ends), text: tm(c.ends ? "business.keep" : c.at ? "business.renew" : "business.approve", { who: await whoIs(who) }) };
  };
  const toWithdraw = async (): Promise<Check> => {
    const c = await state(who);
    if (!c.at || c.ends) return { ok: false, why: tm("why.already") };
    return { ok: true, facts: factsOf("withdraw", who, c.at), text: tm("business.withdraw", { who: await whoIs(who), date: when(c.now + SUSPEND_NOTICE_S) }) };
  };
  return (
    <div className="flex flex-col gap-md">
      <Field label={ts("adminWho")}>
        <input dir="ltr" className={inputCls} placeholder="0x…" data-testid="admin-business-who" value={who} onChange={(e) => setWho(e.target.value.trim())} />
      </Field>
      {s ? (
        <p className={`text-sm ${s.ends ? "text-danger" : "text-muted"}`} data-testid="admin-business-state">
          {!s.at ? t("adminNone") : s.ends ? t("adminEnds", { date: date(s.ends) }) : t("adminApproved", { date: date(s.at) })}
          {s.ends && s.reason ? <span dir="auto" className="block text-muted">{s.reason}</span> : null}
          {!s.ends && recheckDue(s.at, s.now) ? <span className="block text-danger">{t("adminOld")}</span> : null}
        </p>
      ) : null}
      {s && !can ? <p className="text-xs text-muted">{t("adminNotYou")}</p> : null}
      {s && can ? (
        <>
          <ConfirmAction per={who} testid="admin-business-approve" label={t(!s.at ? "adminApprove" : s.ends ? "adminKeep" : "adminRenew")} check={toApprove}
            call={call("approveBusiness", [who])} onDone={done} />
          {s.at && !s.ends ? (
            <>
              <Field label={ts("adminReason")}>
                <input dir="auto" maxLength={200} className={inputCls} data-testid="admin-business-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              <p className="text-xs text-muted">{ts("adminPublic")}</p>
              <ConfirmAction per={who} secondary testid="admin-business-withdraw" label={t("adminWithdraw")} disabled={!reason.trim()} check={toWithdraw}
                call={call("withdrawBusinessApproval", [who, reason.trim()])} onDone={done} />
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** Approvals older than a year: they do not lapse, somebody has to look again. */
function DueList() {
  const t = useTranslations("newSarraf");
  const pc = usePublicClient();
  const date = useFeeDate();
  const due = useQuery({
    queryKey: ["business-due"],
    enabled: !!pc,
    refetchInterval: 60_000,
    retry: 0,
    queryFn: async ({ signal }) => {
      const [{ sarrafs }, block] = await Promise.all([indexerAdmin.sarrafs(signal), pc!.getBlock()]);
      return sarrafs.filter((r) => r.business && recheckDue(r.business.approvedAt, Number(block.timestamp)));
    },
  }).data;
  if (!due?.length) return null;
  return (
    <div data-testid="admin-business-due">
      <Msg tone="danger">{t("adminDue")}</Msg>
      <ul className="mt-sm flex flex-col gap-xs text-sm text-foreground">
        {due.map((r) => (
          <li key={r.sarraf}>
            <span dir="auto">{r.profile?.name ?? ""}</span> <span dir="ltr" className="break-all font-mono text-xs">{r.sarraf}</span>{" "}
            <span className="text-xs text-muted">{t("adminApproved", { date: date(r.business!.approvedAt) })}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The business check: the approver's whole console, and a card of the maintainer's. */
export function BusinessAdmin({ maintainer = false }: { maintainer?: boolean }) {
  const t = useTranslations("newSarraf");
  const tm = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const { address, isApprover } = useRole();
  const approver = useBusinessApprover();
  const qc = useQueryClient();
  const [next, setNext] = useState("");
  if (!approver) return null;
  const check = async (): Promise<Check> => {
    const now = await pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "businessApprover" });
    if (sameAddress(now, next)) return { ok: false, why: tm("why.already") };
    const facts = factsOf("approver", next, now);
    return { ok: true, facts, text: isZero(now) ? tm("business.firstApprover", { next: addr(next) }) : tm("business.newApprover", { next: addr(next), now: addr(now) }) };
  };
  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      <div className="flex flex-col gap-lg" data-testid="admin-business">
        {isZero(approver) ? <Msg tone="danger">{t("adminNoApprover")}</Msg> : <Address label={t("adminApprover")} value={approver} />}
        <DueList />
        <ApprovalForm can={isApprover} />
        {maintainer ? (
          <div className="flex flex-col gap-md border-t border-border pt-md">
            <Field label={t("adminSetApprover")}>
              <input dir="ltr" className={inputCls} placeholder="0x…" data-testid="admin-approver-new" value={next} onChange={(e) => setNext(e.target.value.trim())} />
            </Field>
            {sameAddress(next, address) ? <p className="text-xs text-danger">{tm("why.ownAddress")}</p> : null}
            <ConfirmAction testid="admin-approver-set" label={t("adminSet")} disabled={!usable(next) || sameAddress(next, address)} check={check} word={lastFour(next)}
              call={{ address: a.sarrafRegistry, abi: registryAbi, functionName: "setBusinessApprover", args: [next] }}
              onDone={() => { setNext(""); void qc.invalidateQueries(); }} />
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** What a sarraf without a certification must hold for its members' network fees. */
export function NewSarrafGasAdmin() {
  const t = useTranslations("newSarraf");
  const tm = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const now = useReadContract({ address: a.memberRegistry, abi: memberAbi, functionName: "newSarrafGas" });
  const [amount, setAmount] = useState("");
  const wei = coinInput(amount);
  const ok = wei !== null && wei >= parseEther("1") && wei <= parseEther("1000"); // MemberRegistry.MIN/MAX_NEW_SARRAF_GAS
  const check = async (): Promise<Check> => {
    const c = await pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "newSarrafGas" });
    if (c === wei) return { ok: false, why: tm("why.already") };
    return { ok: true, facts: factsOf("gas", wei, c), text: tm("business.gas", { amount: coins(wei!), now: coins(c) }) };
  };
  return (
    <Card title={t("gasTitle")} hint={t("gasHint", { coin: COIN })}>
      <div className="flex flex-col gap-md">
        <Row label={tm("business.gasNow")} value={now.data === undefined ? "—" : <span data-testid="admin-new-gas-now">{coins(now.data)}</span>} />
        <Field label={tm("business.gasNew", { coin: COIN })}>
          <input dir="ltr" inputMode="decimal" className={inputCls} placeholder="100" data-testid="admin-new-gas" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <ConfirmAction testid="admin-new-gas-set" label={t("adminSet")} disabled={!ok} check={check}
          call={{ address: a.memberRegistry, abi: memberAbi, functionName: "setNewSarrafGas", args: [wei] }}
          onDone={() => { setAmount(""); void now.refetch(); }} />
      </div>
    </Card>
  );
}
