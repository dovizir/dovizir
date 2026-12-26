"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import { recoveryModuleAbi } from "@dovizir/sdk";
import { Card, Msg, Row, TxStatus, btnCls, btn2Cls } from "@/components/v1d-ui";
import { recoveryApi, type QueueRow } from "@/lib/recovery/api";
import { useRampSession } from "@/lib/ramp-auth";
import { short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { reviewCode } from "@/lib/v1h/confirm-code";

/**
 * The review queue for phone + email recovery. The server only proves that
 * both codes were entered; the decision, and the signature, are a person's.
 * Signing needs the dedicated recovery wallet (RecoveryModule.dovizirRecoverer).
 */
export function RecoveryReview() {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const a = useV1();
  const pc = usePublicClient();
  const session = useRampSession();
  const signer = useReadContract({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "dovizirRecoverer" });
  const q = useQuery({
    queryKey: ["recovery-queue", address],
    enabled: !!address,
    retry: 0,
    refetchInterval: 15_000,
    queryFn: () => session.wrap(() => recoveryApi.queue()),
  });
  const isSigner = !!address && signer.data?.toLowerCase() === address.toLowerCase();

  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      <Row label={t("adminSigner")} value={signer.data ? short(signer.data) : "…"} />
      {!isSigner && <Msg>{t("adminNotSigner")}</Msg>}
      {q.isError && <Msg tone="danger">{t("failed")}</Msg>}
      {q.data?.requests.length === 0 && <p className="text-sm text-muted">{t("adminEmpty")}</p>}
      <ul className="flex flex-col gap-md">
        {q.data?.requests.map((r) => (
          <Request key={r.id} r={r} isSigner={isSigner} pc={pc} onChange={() => void q.refetch()} />
        ))}
      </ul>
    </Card>
  );
}

function Request({ r, isSigner, pc, onChange }: {
  r: QueueRow;
  isSigner: boolean;
  pc: ReturnType<typeof usePublicClient>;
  onChange: () => void;
}) {
  const t = useTranslations("recovery");
  const locale = useLocale();
  const a = useV1();
  const tx = useTx();
  const session = useRampSession();
  const [checked, setChecked] = useState(false);
  const when = (s: number) => new Date(s * 1000).toLocaleString(locale);
  // The 7-day wait is measured in CHAIN time, not this computer's clock.
  const chainNow = useQuery({ queryKey: ["chain-now"], enabled: !!pc, refetchInterval: 15_000, queryFn: async () => Number((await pc!.getBlock()).timestamp) });
  const ready = !!r.startedReadyAt && (chainNow.data ?? 0) >= r.startedReadyAt;

  return (
    <li className="rounded-md border border-border p-md text-sm" data-testid="recovery-request">
      <Row label={t("adminAccount")} value={r.handle ? `@${r.handle}` : short(r.account)} />
      <p dir="ltr" className="break-all font-mono text-xs text-muted">{r.account}</p>
      <Row label={t("adminFiled")} value={when(r.createdAt)} />
      {r.contactsUpdatedAt && <Row label={t("adminContactsSet")} value={when(r.contactsUpdatedAt)} />}
      <Row label={t("adminCode")} value={reviewCode(r)} />
      <Row label={t("adminSarraf")} value={r.sarraf ? short(r.sarraf) : "—"} />
      {r.sarrafRequestReadyAt && <Msg tone="danger">{t("adminAlsoSarraf", { when: when(r.sarrafRequestReadyAt) })}</Msg>}
      {!r.optedIn && <Msg tone="danger">{t("adminOptedOut")}</Msg>}
      {r.done ? (
        <Msg tone="success">{t("stateDone")}</Msg>
      ) : r.cancelled ? (
        <>
          <Msg tone="danger">{t("stateCancelled")}</Msg>
          <button className={btn2Cls}
            onClick={async () => { await session.wrap(() => recoveryApi.reject(r.id)).catch(() => {}); onChange(); }}>
            {t("adminReject")}
          </button>
        </>
      ) : r.startedReadyAt ? (
        <>
          <p className="my-sm text-muted">{t("adminStarted", { when: when(r.startedReadyAt) })}</p>
          <button className={btnCls} disabled={!ready || tx.state.status === "pending"}
            onClick={async () => { await tx.send({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "executeDovizir", args: [r.account] }); onChange(); }}>
            {t("adminComplete")}
          </button>
        </>
      ) : (
        <>
          <label className="my-sm flex items-start gap-sm">
            <input type="checkbox" data-testid="admin-checked" checked={checked} onChange={(e) => setChecked(e.target.checked)} className="mt-1 size-5 shrink-0" />
            {t("adminCheck")}
          </label>
          <div className="flex flex-wrap gap-sm">
            <button className={btnCls} data-testid="admin-start" disabled={!isSigner || !checked || !r.optedIn || tx.state.status === "pending"}
              onClick={async () => {
                const h = await tx.send({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "initiateDovizir", args: [r.account, r.x, r.y] });
                if (h) await pc!.waitForTransactionReceipt({ hash: h });
                onChange();
              }}>
              {t("adminStart")}
            </button>
            <button className={btn2Cls}
              onClick={async () => { await session.wrap(() => recoveryApi.reject(r.id)).catch(() => {}); onChange(); }}>
              {t("adminReject")}
            </button>
          </div>
        </>
      )}
      <TxStatus state={tx.state} />
    </li>
  );
}
