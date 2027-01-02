import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import { formatEther, isAddress, parseEther, type Hex } from "viem";
import { getChain } from "@dovizir/sdk";
import { Card, Row, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { memberAbi, registryAbi } from "@/lib/v1d/abi";
import { short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { indexer, indexerAdmin } from "@/lib/indexer";
import { recheckDue } from "@/lib/v1d/new-sarraf";

const ZERO = /^0x0{40}$/;

export function useBusinessApprover() {
  const a = useV1();
  return useReadContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "businessApprover" }).data;
}

/** Approve a checked business, renew the date, or withdraw the approval (the approver's wallet). */
function ApprovalForm({ can }: { can: boolean }) {
  const t = useTranslations("newSarraf");
  const ts = useTranslations("suspend");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const tx = useTx();
  const date = useFeeDate();
  const [who, setWho] = useState("");
  const [reason, setReason] = useState("");
  const ok = isAddress(who);
  const q = useQuery({
    queryKey: ["business", who],
    enabled: ok && !!pc,
    refetchInterval: 10_000, // the reason comes from the indexer, a little later
    queryFn: async () => {
      const read = (functionName: "businessApprovedAt" | "approvalEndsAt") =>
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName, args: [who as Hex] });
      const [at, ends, block] = await Promise.all([read("businessApprovedAt"), read("approvalEndsAt"), pc!.getBlock()]);
      const reasonGiven = await indexer.sarraf(who).then((r) => r.business?.reason).catch(() => undefined);
      const now = Number(block.timestamp);
      const over = ends !== 0n && now >= Number(ends);
      return { at: over ? 0 : Number(at), ends: over ? 0 : Number(ends), now, reason: reasonGiven };
    },
  });
  const s = ok ? q.data : undefined;
  const busy = tx.state.status === "pending";
  async function write(functionName: "approveBusiness" | "withdrawBusinessApproval", args: readonly unknown[]) {
    await tx.send({ address: a.sarrafRegistry, abi: registryAbi, functionName, args });
    void qc.invalidateQueries({ queryKey: ["business"] });
    void qc.invalidateQueries({ queryKey: ["business-due"] });
  }
  return (
    <div className="flex flex-col gap-sm">
      <input dir="ltr" className={inputCls} placeholder="0x…" aria-label={ts("adminWho")} data-testid="admin-business-who" value={who} onChange={(e) => setWho(e.target.value.trim())} />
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
          <button className={btnCls} data-testid="admin-business-approve" disabled={busy} onClick={() => write("approveBusiness", [who])}>
            {t(!s.at ? "adminApprove" : s.ends ? "adminKeep" : "adminRenew")}
          </button>
          {s.at && !s.ends ? (
            <>
              <input dir="auto" maxLength={200} className={inputCls} placeholder={ts("adminReason")} aria-label={ts("adminReason")} data-testid="admin-business-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
              <p className="text-xs text-muted">{ts("adminPublic")}</p>
              <button className={btn2Cls} data-testid="admin-business-withdraw" disabled={!reason.trim() || busy} onClick={() => write("withdrawBusinessApproval", [who, reason.trim()])}>
                {t("adminWithdraw")}
              </button>
            </>
          ) : null}
        </>
      ) : null}
      <TxStatus state={tx.state} />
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
  const a = useV1();
  const { address } = useAccount();
  const approver = useBusinessApprover();
  const qc = useQueryClient();
  const tx = useTx();
  const [next, setNext] = useState("");
  if (!approver) return null;
  const none = ZERO.test(approver);
  const valid = isAddress(next) && next.toLowerCase() !== address?.toLowerCase() && !ZERO.test(next);
  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      <div className="flex flex-col gap-md" data-testid="admin-business">
        {none ? <Msg tone="danger">{t("adminNoApprover")}</Msg> : <Row label={t("adminApprover")} value={<span dir="ltr" className="font-mono">{short(approver)}</span>} />}
        <DueList />
        <ApprovalForm can={!!address && approver.toLowerCase() === address.toLowerCase()} />
        {maintainer ? (
          <div className="flex flex-wrap items-center gap-sm border-t border-border pt-md">
            <input dir="ltr" className={`${inputCls} min-w-0 flex-1`} placeholder={`${t("adminSetApprover")} (0x…)`} aria-label={t("adminSetApprover")} data-testid="admin-approver-new" value={next} onChange={(e) => setNext(e.target.value.trim())} />
            <button className={btn2Cls} data-testid="admin-approver-set" disabled={!valid || tx.state.status === "pending"}
              onClick={async () => { await tx.send({ address: a.sarrafRegistry, abi: registryAbi, functionName: "setBusinessApprover", args: [next] }); setNext(""); void qc.invalidateQueries(); }}>
              {t("adminSet")}
            </button>
            <TxStatus state={tx.state} />
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** What a sarraf without a certification must hold for its members' network fees. */
export function NewSarrafGasAdmin() {
  const t = useTranslations("newSarraf");
  const a = useV1();
  const coin = getChain().nativeCurrency.symbol;
  const now = useReadContract({ address: a.memberRegistry, abi: memberAbi, functionName: "newSarrafGas" });
  const tx = useTx();
  const [amount, setAmount] = useState("");
  let wei = 0n;
  try {
    wei = amount ? parseEther(amount) : 0n;
  } catch {
    /* not a number */
  }
  const ok = wei >= parseEther("1") && wei <= parseEther("1000");
  return (
    <Card title={t("gasTitle")} hint={t("gasHint", { coin })}>
      <Row label={t("gasTitle")} value={now.data === undefined ? "—" : `${formatEther(now.data)} ${coin}`} />
      <div className="mt-sm flex flex-wrap items-center gap-sm">
        <input dir="ltr" inputMode="decimal" className={`${inputCls} max-w-[12rem]`} placeholder="100" aria-label={t("gasTitle")} data-testid="admin-new-gas" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <button className={btnCls} data-testid="admin-new-gas-set" disabled={!ok || tx.state.status === "pending"}
          onClick={async () => { await tx.send({ address: a.memberRegistry, abi: memberAbi, functionName: "setNewSarrafGas", args: [wei] }); setAmount(""); void now.refetch(); }}>
          {t("adminSet")}
        </button>
      </div>
      <TxStatus state={tx.state} />
    </Card>
  );
}
