"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, Field, Row, inputCls } from "@/components/v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { registryAbi } from "@/lib/v1d/abi";
import { indexer } from "@/lib/indexer";
import { pendingFloorRise, CERTIFIED_NOTICE_S, NEWCOMER_NOTICE_S } from "@/lib/v1d/desk-math";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "./confirm";
import { EVALUATE_COOLDOWN_S, LOW_STREAK_TO_DROP, SUSPEND_NOTICE_S, factsOf, usable, usdtInput, type Check } from "./rules";
import { useChainNow, useWhen, usdt, whoIs } from "./shared";

/** Suspend a sarraf (7 days' public notice, with a reason), or cancel / lift it. */
export function SuspendCard() {
  const t = useTranslations("suspend");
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
  const read = async (w: Hex) => {
    const [from, now] = await Promise.all([
      pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "suspendedFrom", args: [w] }),
      chainNow(),
    ]);
    return { from: Number(from), now };
  };
  const q = useQuery({
    queryKey: ["suspension", who],
    enabled: ok && !!pc,
    queryFn: async () => ({ ...(await read(who as Hex)), reason: await indexer.sarraf(who).then((r) => r.suspension?.reason).catch(() => undefined) }),
  });
  const s = ok ? q.data : undefined;
  const toSuspend = async (): Promise<Check> => {
    const c = await read(who as Hex);
    if (c.from) return { ok: false, why: tm("why.already") };
    return { ok: true, facts: factsOf("suspend", who, c.from), text: tm("suspend.text", { who: await whoIs(who), date: when(c.now + SUSPEND_NOTICE_S) }) };
  };
  const toLift = async (): Promise<Check> => {
    const c = await read(who as Hex);
    if (!c.from) return { ok: false, why: tm("why.already") };
    return { ok: true, facts: factsOf("lift", who, c.from), text: tm("suspend.liftText", { who: await whoIs(who) }) };
  };
  const call = (functionName: string, args: readonly unknown[]) => ({ address: a.sarrafRegistry, abi: registryAbi, functionName, args });
  const done = () => void qc.invalidateQueries({ queryKey: ["suspension"] });
  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      <div className="flex flex-col gap-md" data-testid="admin-suspend">
        <Field label={t("adminWho")}>
          <input dir="ltr" className={inputCls} placeholder="0x…" data-testid="admin-suspend-who" value={who} onChange={(e) => setWho(e.target.value.trim())} />
        </Field>
        {s ? (
          <p className={`text-sm ${s.from ? "text-danger" : "text-muted"}`} data-testid="admin-suspend-state">
            {s.from ? t(s.now >= s.from ? "adminNow" : "adminAnnounced", { date: date(s.from) }) : t("adminNone")}
            {s.from && s.reason ? <span dir="auto" className="block text-muted">{s.reason}</span> : null}
          </p>
        ) : null}
        {s && !s.from ? (
          <>
            <Field label={t("adminReason")}>
              <input dir="auto" maxLength={200} className={inputCls} data-testid="admin-suspend-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <p className="text-xs text-muted">{t("adminPublic")}</p>
            <ConfirmAction key="suspend" per={who} testid="admin-suspend-go" label={t("adminAnnounce")} disabled={!reason.trim()} check={toSuspend}
              call={call("suspend", [who, reason.trim()])} onDone={done} />
          </>
        ) : null}
        {s?.from ? (
          <ConfirmAction key="lift" per={who} secondary testid="admin-unsuspend" label={t(s.now >= s.from ? "adminLift" : "adminCancel")} check={toLift}
            call={call("unsuspend", [who])} onDone={done} />
        ) : null}
      </div>
    </Card>
  );
}

/** SarrafRegistry.evaluateFor: the certification check a sarraf did not ask for itself. */
export function EvaluateCard() {
  const t = useTranslations("maintainer.controls");
  const tv = useTranslations("v1d");
  const ts = useTranslations("suspend");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const chainNow = useChainNow();
  const when = useWhen();
  const [who, setWho] = useState("");
  const ok = usable(who);
  const read = async (w: Hex) => {
    const r = { address: a.sarrafRegistry, abi: registryAbi } as const;
    const [certified, twab, line, streak, last, now] = await Promise.all([
      pc!.readContract({ ...r, functionName: "isCertified", args: [w] }),
      pc!.readContract({ ...r, functionName: "twabOf", args: [w] }),
      pc!.readContract({ ...r, functionName: "exitThreshold" }),
      pc!.readContract({ ...r, functionName: "lowStreak", args: [w] }),
      pc!.readContract({ ...r, functionName: "lastEvaluatedAt", args: [w] }),
      chainNow(),
    ]);
    return { certified, twab, line, streak, next: Number(last) ? Number(last) + EVALUATE_COOLDOWN_S : 0, now };
  };
  const s = useQuery({ queryKey: ["evaluate", who], enabled: ok && !!pc, queryFn: () => read(who as Hex) }).data;
  const check = async (): Promise<Check> => {
    const c = await read(who as Hex);
    if (!c.certified) return { ok: false, why: t("evaluate.notCertified") };
    if (c.now < c.next) return { ok: false, why: t("why.notYet", { date: when(c.next) }) };
    const low = c.twab < c.line;
    const args = { who: await whoIs(who), average: usdt(c.twab), line: usdt(c.line) };
    const text = !low ? t("evaluate.fine", args)
      : c.streak + 1 >= LOW_STREAK_TO_DROP ? t("evaluate.drops", args)
      : t("evaluate.low", { ...args, n: c.streak + 1 });
    return { ok: true, facts: factsOf(who, low, c.streak), text }; // the average moves every second; which side of the line does not
  };
  return (
    <Card title={t("evaluate.title")} hint={t("evaluate.hint")}>
      <div className="flex flex-col gap-md" data-testid="admin-evaluate">
        <Field label={ts("adminWho")}>
          <input dir="ltr" className={inputCls} placeholder="0x…" value={who} onChange={(e) => setWho(e.target.value.trim())} />
        </Field>
        {ok && s ? (
          <div>
            <Row label={tv("certStatus")} value={<bdi>{s.certified ? tv("certified") : tv("notCertified")}</bdi>} />
            <Row label={tv("twabNow")} value={usdt(s.twab)} />
            <Row label={t("evaluate.lowCount")} value={`${s.streak} / ${LOW_STREAK_TO_DROP}`} />
          </div>
        ) : null}
        <ConfirmAction per={who} testid="admin-evaluate-go" secondary label={t("evaluate.go")} disabled={!ok || !s?.certified} check={check}
          call={{ address: a.sarrafRegistry, abi: registryAbi, functionName: "evaluateFor", args: [who] }}
          onDone={() => void qc.invalidateQueries({ queryKey: ["evaluate"] })} />
      </div>
    </Card>
  );
}

/** The certification minimum: lowering at once, raising with 30 and 60 days' notice. */
export function FloorCard() {
  const t = useTranslations("cert");
  const tm = useTranslations("maintainer.controls");
  const tv = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const chainNow = useChainNow();
  const date = useFeeDate();
  const [v, setV] = useState("");
  const read = async () => {
    const one = (functionName: "floor" | "certifiedFloor" | "scheduledFloor" | "MAX_FLOOR" | "MIN_ENTRY_TWAB" | "floorRaisedAt") =>
      pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName }) as Promise<bigint>;
    const [entry, held, scheduled, max, min, raisedAt, now] = await Promise.all([
      one("floor"), one("certifiedFloor"), one("scheduledFloor"), one("MAX_FLOOR"), one("MIN_ENTRY_TWAB"), one("floorRaisedAt"), chainNow(),
    ]);
    return { entry, held, max, min, now, pending: pendingFloorRise(scheduled, Number(raisedAt), true, now) };
  };
  const q = useQuery({ queryKey: ["cert-floor"], enabled: !!pc, queryFn: read });
  if (!q.data) return <Card title={t("adminTitle")}><p className="text-sm text-muted">…</p></Card>;
  const { entry, held, max, min, pending } = q.data;
  const next = usdtInput(v);
  // While a rise is under way only the current minimum (or lower) is accepted.
  const ok = next !== null && next >= min && next <= max && (next !== held || !!pending) && (next <= held || !pending);
  const check = async (): Promise<Check> => {
    const c = await read();
    if (next! > c.held && c.pending) return { ok: false, why: tm("floor.pending", { date: date(c.pending.at) }) };
    const facts = factsOf("floor", next, c.held, c.entry, c.pending?.floor);
    return next! <= c.held
      ? { ok: true, facts, text: tm("floor.lower", { amount: usdt(next!), now: usdt(c.held) }) }
      : { ok: true, facts, text: tm("floor.raise", { amount: usdt(next!), newcomers: date(c.now + NEWCOMER_NOTICE_S), certified: date(c.now + CERTIFIED_NOTICE_S) }) };
  };
  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      <div data-testid="admin-floor" className="flex flex-col gap-md">
        <div>
          <Row label={t("adminNewcomers")} value={usdt(entry)} />
          <Row label={t("adminCertified")} value={usdt(held)} />
          {pending ? <p className="py-xs text-xs text-danger">{t("adminRise", { amount: usdt(pending.floor), date: date(pending.at) })}</p> : null}
        </div>
        <Field label={t("adminNew")}>
          <input dir="ltr" inputMode="decimal" className={inputCls} value={v} onChange={(e) => setV(e.target.value)} />
        </Field>
        <ConfirmAction testid="admin-floor-set" label={tv("set")} disabled={!ok} check={check}
          call={{ address: a.sarrafRegistry, abi: registryAbi, functionName: "setFloor", args: [next] }}
          onDone={() => { setV(""); void qc.invalidateQueries({ queryKey: ["cert-floor"] }); }} />
      </div>
    </Card>
  );
}
