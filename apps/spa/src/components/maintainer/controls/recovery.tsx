"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import type { Hex } from "viem";
import { recoveryModuleAbi } from "@dovizir/sdk";
import { Card, Field, Msg, Row, btn2Cls, inputCls } from "@/components/v1d-ui";
import { recoveryApi, type QueueRow } from "@/lib/recovery/api";
import { useRampSession } from "@/lib/ramp-auth";
import { short, useV1 } from "@/lib/v1d/use-v1d";
import { reviewCode } from "@/lib/v1h/confirm-code";
import { ConfirmAction } from "./confirm";
import { ZERO_ADDRESS, factsOf, isZero, lastFour, sameAddress, usable, type Check } from "./rules";
import { Address, addr } from "./shared";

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
  const tm = useTranslations("maintainer.controls.recovery");
  const name = r.handle ? `\u2066@${r.handle}\u2069` : addr(r.account);
  const request = () => pc!.readContract({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "dovizirRequestOf", args: [r.account as Hex] });
  const toStart = async (): Promise<Check> => {
    const [now, chosen] = await Promise.all([
      request(),
      pc!.readContract({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "dovizirRecoveryOf", args: [r.account as Hex] }),
    ]);
    if (!chosen) return { ok: false, why: t("adminOptedOut") };
    return { ok: true, facts: factsOf("start", r.account, r.x, r.y, now.readyAt), text: tm("startText", { who: name }) };
  };
  const toComplete = async (): Promise<Check> => {
    const now = await request();
    // The contract completes whatever request is pending: it must be the reviewed key's.
    if (!now.readyAt || !sameAddress(now.x, r.x) || !sameAddress(now.y, r.y)) return { ok: false, why: t("stateCancelled") };
    return { ok: true, facts: factsOf("complete", r.account, now.x, now.y), text: tm("completeText", { who: name }) };
  };
  const session = useRampSession();
  const [checked, setChecked] = useState(false);
  const when = (s: number) => new Date(s * 1000).toLocaleString(locale);
  // The 7-day wait is measured in CHAIN time, not this computer's clock.
  const chainNow = useQuery({ queryKey: ["chain-now"], enabled: !!pc, refetchInterval: 15_000, queryFn: async () => Number((await pc!.getBlock()).timestamp) });
  const ready = !!r.startedReadyAt && (chainNow.data ?? 0) >= r.startedReadyAt;

  return (
    <li className="rounded-md border border-border p-md text-sm" data-testid="recovery-request">
      <Row label={t("adminAccount")} value={r.handle ? `@${r.handle}` : short(r.account)} />
      <p dir="ltr" className="break-all text-balance font-mono text-xs text-muted">{r.account}</p>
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
          <ConfirmAction per={r.account} label={t("adminComplete")} disabled={!ready} check={toComplete} onDone={onChange}
            call={{ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "executeDovizir", args: [r.account] }} />
        </>
      ) : (
        <>
          <label className="my-sm flex items-start gap-sm">
            <input type="checkbox" data-testid="admin-checked" checked={checked} onChange={(e) => setChecked(e.target.checked)} className="mt-1 size-5 shrink-0" />
            {t("adminCheck")}
          </label>
          <div className="flex flex-wrap gap-sm">
            <ConfirmAction per={r.account} label={t("adminStart")} testid="admin-start" disabled={!isSigner || !checked || !r.optedIn} check={toStart} onDone={onChange}
              call={{ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "initiateDovizir", args: [r.account, r.x, r.y] }} />
            <button className={btn2Cls}
              onClick={async () => { await session.wrap(() => recoveryApi.reject(r.id)).catch(() => {}); onChange(); }}>
              {t("adminReject")}
            </button>
          </div>
        </>
      )}
    </li>
  );
}

/** RecoveryModule.setDovizirRecoverer: which key may start recoveries for Dovizir. */
export function RecoveryKeyCard() {
  const t = useTranslations("maintainer.controls");
  const tr = useTranslations("recovery");
  const a = useV1();
  const pc = usePublicClient();
  const { address } = useAccount();
  const [next, setNext] = useState("");
  const c = { address: a.recoveryModule, abi: recoveryModuleAbi } as const;
  const q = useReadContract({ ...c, functionName: "dovizirRecoverer" });
  const check = (to: string) => async (): Promise<Check> => {
    const now = await pc!.readContract({ ...c, functionName: "dovizirRecoverer" });
    if (sameAddress(now, to)) return { ok: false, why: t("why.already") };
    return { ok: true, facts: factsOf("recoverer", to, now), text: isZero(to) ? t("recovery.offText") : t("recovery.keyText", { next: addr(to) }) };
  };
  const done = () => { setNext(""); void q.refetch(); };
  return (
    <Card title={t("recovery.keyTitle")} hint={t("recovery.keyHint")}>
      <div className="flex flex-col gap-md" data-testid="admin-recoverer">
        {q.data ? <Address label={tr("adminSigner")} value={q.data} none={t("recovery.none")} /> : null}
        <Field label={t("recovery.keyNew")}>
          <input dir="ltr" className={inputCls} placeholder="0x…" value={next} onChange={(e) => setNext(e.target.value.trim())} />
        </Field>
        {sameAddress(next, address) ? <p className="text-xs text-danger">{t("why.ownAddress")}</p> : null}
        <ConfirmAction testid="admin-recoverer-set" label={t("recovery.keySet")} disabled={!usable(next) || sameAddress(next, address)} check={check(next)} word={lastFour(next)}
          call={{ ...c, functionName: "setDovizirRecoverer", args: [next] }} onDone={done} />
        {q.data && !isZero(q.data) ? (
          <ConfirmAction key="off" secondary testid="admin-recoverer-off" label={t("recovery.off")} check={check(ZERO_ADDRESS)}
            call={{ ...c, functionName: "setDovizirRecoverer", args: [ZERO_ADDRESS] }} onDone={done} />
        ) : null}
      </div>
    </Card>
  );
}
