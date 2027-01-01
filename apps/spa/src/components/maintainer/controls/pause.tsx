"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { Card, Msg } from "@/components/v1d-ui";
import { guardAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "./confirm";
import { PAUSE_COOLDOWN_S, PAUSE_MAX_S, factsOf, pauseState, type Check } from "./rules";
import { useChainNow, useWhen } from "./shared";

/** ProtocolGuard.pause / unpause. */
export function PauseCard() {
  const t = useTranslations("maintainer.controls");
  const tv = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const chainNow = useChainNow();
  const when = useWhen();
  const read = async () => {
    const [until, now] = await Promise.all([
      pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "pausedUntil" }),
      chainNow(),
    ]);
    return { until: Number(until), now, ...pauseState(Number(until), now) };
  };
  const s = useQuery({ queryKey: ["pause"], enabled: !!pc, refetchInterval: 15_000, queryFn: read }).data;
  const done = () => { for (const k of ["pause", "v1d-admin"]) void qc.invalidateQueries({ queryKey: [k] }); };

  const toPause = async (): Promise<Check> => {
    const c = await read();
    if (c.paused) return { ok: false, why: t("why.already") };
    if (!c.canPause) return { ok: false, why: t("why.notYet", { date: when(c.nextAt) }) };
    return { ok: true, facts: factsOf("pause", c.until), text: t("pause.text", { until: when(c.now + PAUSE_MAX_S) }) };
  };
  const toEnd = async (): Promise<Check> => {
    const c = await read();
    if (!c.paused) return { ok: false, why: t("why.already") };
    return { ok: true, facts: factsOf("unpause", c.until), text: t("pause.endText", { date: when(c.now + PAUSE_COOLDOWN_S) }) };
  };

  return (
    <Card title={tv("pauseTitle")} hint={tv("pauseRules")}>
      <div className="flex flex-col gap-md" data-testid="admin-pause">
        {s ? <Msg tone={s.paused ? "danger" : "success"}>{s.paused ? t("pause.paused", { date: when(s.until) }) : t("pause.running")}</Msg> : null}
        {s && !s.paused ? (
          <>
            {!s.canPause ? <p className="text-sm text-muted">{t("pause.next", { date: when(s.nextAt) })}</p> : null}
            <ConfirmAction key="pause" testid="admin-pause-go" label={t("pause.go")} disabled={!s.canPause} check={toPause} onDone={done}
              call={{ address: a.protocolGuard, abi: guardAbi, functionName: "pause", args: [] }} />
          </>
        ) : null}
        {s?.paused ? (
          <ConfirmAction key="end" testid="admin-pause-end" label={t("pause.end")} check={toEnd} onDone={done}
            call={{ address: a.protocolGuard, abi: guardAbi, functionName: "unpause", args: [] }} />
        ) : null}
      </div>
    </Card>
  );
}
