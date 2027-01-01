"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, Field, Msg, inputCls } from "@/components/v1d-ui";
import { Line } from "@/components/desk/issuance-fee";
import { entryPointAbi, paymasterAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "../controls/confirm";
import { DAY, coinInput, factsOf, lastFour, usable, type Check } from "../controls/rules";
import { COIN, addr, coins, useChainNow, useRole, useWhen, usdt } from "../controls/shared";

/** The paymaster's money that is Dovizir's own, and its stake. Never a sarraf's balance. */
function usePaymaster() {
  const a = useV1();
  const pc = usePublicClient();
  const { address } = useRole();
  const chainNow = useChainNow();
  const p = { address: a.paymaster, abi: paymasterAbi } as const;
  const read = async () => {
    const [fund, all, kept, ep, mine, now] = await Promise.all([
      pc!.readContract({ ...p, functionName: "maintainerFund" }),
      pc!.readContract({ ...p, functionName: "getDeposit" }),
      pc!.readContract({ ...p, functionName: "maintainerUsdt" }),
      pc!.readContract({ ...p, functionName: "entryPoint" }),
      pc!.getBalance({ address: address! }),
      chainNow(),
    ]);
    const info = await pc!.readContract({ address: ep, abi: entryPointAbi, functionName: "getDepositInfo", args: [a.paymaster] });
    return { fund, all, kept, mine, now, staked: info.staked, stake: info.stake, delay: info.unstakeDelaySec, freeAt: info.withdrawTime };
  };
  return { p, read, q: useQuery({ queryKey: ["paymaster-own", address], enabled: !!pc && !!address, refetchInterval: 30_000, queryFn: read }) };
}

/** DovizirPaymaster deposit, withdrawTo, withdrawUsdt. */
export function ReserveCard() {
  const t = useTranslations("maintainer.money.reserve");
  const tw = useTranslations("maintainer.controls");
  const qc = useQueryClient();
  const { address } = useRole();
  const { p, read, q } = usePaymaster();
  const [add, setAdd] = useState("");
  const [take, setTake] = useState("");
  const [to, setTo] = useState("");
  const s = q.data;
  const addWei = coinInput(add);
  const takeWei = coinInput(take);
  const target = to || address || "";
  const done = () => { setAdd(""); setTake(""); setTo(""); void qc.invalidateQueries({ queryKey: ["paymaster-own"] }); };
  const toAdd = async (): Promise<Check> => {
    const c = await read();
    if (c.mine <= addWei!) return { ok: false, why: t("tooLittle", { amount: coins(c.mine) }) };
    return { ok: true, facts: factsOf("add", addWei), text: t("addText", { amount: coins(addWei!) }) };
  };
  const toTake = async (): Promise<Check> => {
    const c = await read();
    if (c.fund < takeWei!) return { ok: false, why: t("tooMuch", { amount: coins(c.fund) }) };
    // The reserve moves with every sponsored transaction: only what is taken is a fact.
    return { ok: true, facts: factsOf("take", takeWei, target), text: t("takeText", { amount: coins(takeWei!), who: addr(target), left: coins(c.fund - takeWei!) }) };
  };
  const toUsdt = async (): Promise<Check> => {
    const c = await read();
    if (!c.kept) return { ok: false, why: tw("why.already") };
    return { ok: true, facts: factsOf("usdt", address), text: t("usdtText", { amount: usdt(c.kept), who: addr(address!) }) };
  };
  return (
    <Card title={t("title")} hint={t("hint")}>
      <div className="flex flex-col gap-md text-sm" data-testid="money-reserve">
        {q.isError ? <Msg tone="danger">{t("unreadable")}</Msg> : null}
        {s ? (
          <div>
            <Line strong label={t("own")} value={coins(s.fund)} />
            <Line label={t("sarrafs")} value={coins(s.all > s.fund ? s.all - s.fund : 0n)} />
            <Line label={t("yours")} value={coins(s.mine)} />
          </div>
        ) : null}
        <Field label={t("add", { coin: COIN })}>
          <input dir="ltr" inputMode="decimal" className={inputCls} data-testid="reserve-add" value={add} onChange={(e) => setAdd(e.target.value)} />
        </Field>
        <ConfirmAction testid="reserve-add-go" label={t("addGo")} disabled={!addWei} check={toAdd} onDone={done}
          call={{ ...p, functionName: "deposit", args: [], value: addWei ?? 0n }} />
        <div className="flex flex-col gap-md border-t border-border pt-md">
          <Field label={t("take", { coin: COIN })}>
            <input dir="ltr" inputMode="decimal" className={inputCls} data-testid="reserve-take" value={take} onChange={(e) => setTake(e.target.value)} />
          </Field>
          <Field label={t("to")}>
            <input dir="ltr" className={inputCls} placeholder={address} value={to} onChange={(e) => setTo(e.target.value.trim())} />
          </Field>
          <ConfirmAction secondary testid="reserve-take-go" label={t("takeGo")} disabled={!takeWei || !usable(target)} check={toTake} word={lastFour(target)} onDone={done}
            call={{ ...p, functionName: "withdrawTo", args: [target as Hex, takeWei] }} />
        </div>
        {s?.kept ? (
          <div className="flex flex-col gap-md border-t border-border pt-md">
            <Line label={t("kept")} value={usdt(s.kept)} />
            <ConfirmAction secondary label={t("usdtGo")} check={toUsdt} onDone={done} call={{ ...p, functionName: "withdrawUsdt", args: [address] }} />
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** DovizirPaymaster addStake, unlockStake, withdrawStake. */
export function StakeCard() {
  const t = useTranslations("maintainer.money.stake");
  const tw = useTranslations("maintainer.controls");
  const qc = useQueryClient();
  const when = useWhen();
  const { address } = useRole();
  const { p, read, q } = usePaymaster();
  const [add, setAdd] = useState("");
  const wei = coinInput(add);
  const s = q.data;
  const word = tw("confirm.word");
  // The EntryPoint refuses a shorter delay than the one already set.
  const delay = Math.max(DAY, s?.delay ?? 0);
  const done = () => { setAdd(""); void qc.invalidateQueries({ queryKey: ["paymaster-own"] }); };
  const facts = (c: Awaited<ReturnType<typeof read>>) => factsOf("stake", wei, c.stake, c.staked, c.freeAt, c.delay);
  const toAdd = async (): Promise<Check> => {
    const c = await read();
    if (c.mine <= wei!) return { ok: false, why: t("tooLittle", { amount: coins(c.mine) }) };
    return { ok: true, facts: facts(c), text: t("addText", { amount: coins(wei!), days: delay / DAY }) };
  };
  const toUnlock = async (): Promise<Check> => {
    const c = await read();
    if (!c.staked) return { ok: false, why: tw("why.already") };
    return { ok: true, facts: facts(c), text: t("unlockText", { amount: coins(c.stake), date: when(c.now + c.delay) }) };
  };
  const toTake = async (): Promise<Check> => {
    const c = await read();
    if (c.staked || !c.stake) return { ok: false, why: tw("why.already") };
    if (c.now < c.freeAt) return { ok: false, why: tw("why.notYet", { date: when(c.freeAt) }) };
    return { ok: true, facts: facts(c), text: t("takeText", { amount: coins(c.stake), who: addr(address!) }) };
  };
  return (
    <Card title={t("title")} hint={t("hint")}>
      <div className="flex flex-col gap-md text-sm" data-testid="money-stake">
        {s ? <Line strong label={t("now")} value={coins(s.stake)} /> : null}
        {s && !s.staked && s.stake > 0n ? <Msg tone="danger">{t("unlocking", { date: when(s.freeAt) })}</Msg> : null}
        {s && !s.stake ? <Msg tone="danger">{t("nothing")}</Msg> : null}
        <Field label={t("add", { coin: COIN })}>
          <input dir="ltr" inputMode="decimal" className={inputCls} value={add} onChange={(e) => setAdd(e.target.value)} />
        </Field>
        <ConfirmAction label={t("addGo")} disabled={!wei || !s} check={toAdd} onDone={done} call={{ ...p, functionName: "addStake", args: [delay], value: wei ?? 0n }} />
        {s?.staked ? (
          <ConfirmAction key="unlock" secondary label={t("unlock")} check={toUnlock} word={word} onDone={done} call={{ ...p, functionName: "unlockStake", args: [] }} />
        ) : null}
        {s && !s.staked && s.stake > 0n ? (
          <ConfirmAction key="take" secondary label={t("takeGo")} disabled={s.now < s.freeAt} check={toTake} word={word} onDone={done} call={{ ...p, functionName: "withdrawStake", args: [address] }} />
        ) : null}
      </div>
    </Card>
  );
}
