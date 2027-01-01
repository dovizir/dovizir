"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { Card, Field, Msg, btn2Cls, inputCls } from "@/components/v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { costTreasuryAbi } from "@/lib/v1d/abi";
import { bpsPercent } from "@/lib/v1d/issuance-fee";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "../controls/confirm";
import { TREASURY_NOTICE_S, charityArgs, excess, factsOf, lastFour, sameAddress, usable, usdtInput, type CharityRow, type Check } from "../controls/rules";
import { Address, addr, ltr, usdt, useChainNow, useNames, useRole } from "../controls/shared";

type Entry = { wallet: `0x${string}`; shareBps: number; name: string };

function Entries({ list }: { list: readonly Entry[] }) {
  return (
    <ul className="flex flex-col gap-sm text-sm">
      {list.map((e) => (
        <li key={e.wallet + e.name}>
          <span dir="auto" className="font-medium text-foreground">{e.name}</span> <span className="text-foreground">{ltr(`${bpsPercent(e.shareBps)}%`)}</span>
          <span dir="ltr" className="block break-all text-start font-mono text-[11px] text-muted rtl:text-end">{e.wallet}</span>
        </li>
      ))}
    </ul>
  );
}

const EMPTY: CharityRow = { wallet: "", percent: "", name: "" };

/** CostTreasury distribute, proposeCharities, replaceGovernor, claim. */
export function CharityCard() {
  const t = useTranslations("maintainer.money.charity");
  const tw = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const chainNow = useChainNow();
  const date = useFeeDate();
  const names = useNames();
  const { address } = useRole();
  const [rows, setRows] = useState<CharityRow[]>([EMPTY]);
  const [next, setNext] = useState("");
  const c = { address: a.costTreasury, abi: costTreasuryAbi } as const;
  const read = async () => {
    const [list, pending, pendingAt, governor, replaced, funds, reserve, due, now] = await Promise.all([
      pc!.readContract({ ...c, functionName: "charities" }), pc!.readContract({ ...c, functionName: "pendingCharities" }),
      pc!.readContract({ ...c, functionName: "pendingListAt" }), pc!.readContract({ ...c, functionName: "governor" }),
      pc!.readContract({ ...c, functionName: "governorReplaced" }), pc!.readContract({ ...c, functionName: "funds" }),
      pc!.readContract({ ...c, functionName: "reserve" }), pc!.readContract({ ...c, functionName: "claimsDue" }), chainNow(),
    ]);
    const owed = await Promise.all(list.map((e) => pc!.readContract({ ...c, functionName: "owed", args: [e.wallet] })));
    return { list, pending, pendingAt: Number(pendingAt), governor, replaced, free: excess(funds, reserve, due), keep: reserve + due, now, owed };
  };
  const s = useQuery({ queryKey: ["charities"], enabled: !!pc, refetchInterval: 30_000, queryFn: read }).data;
  const done = () => { setRows([EMPTY]); setNext(""); for (const k of ["charities", "cost-treasury"]) void qc.invalidateQueries({ queryKey: [k] }); };
  const mine = sameAddress(s?.governor, address);
  const args = charityArgs(rows, a.costTreasury);
  const edit = (i: number, patch: Partial<CharityRow>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const toGive = async (): Promise<Check> => {
    const d = await read();
    if (!d.list.length) return { ok: false, why: t("noList") };
    if (!d.free) return { ok: false, why: t("nothing") };
    return { ok: true, facts: factsOf("give", ...d.list.map((e) => e.wallet + e.shareBps)), text: t("giveText", { amount: usdt(d.free), n: d.list.length, keep: usdt(d.keep) }) };
  };
  const toPropose = async (): Promise<Check> => {
    const d = await read();
    return { ok: true, facts: factsOf("list", JSON.stringify(args), d.pendingAt, d.list.length), text: t("proposeText", { names: names(args![2]), date: date(d.now + TREASURY_NOTICE_S) }) };
  };
  const toReplace = async (): Promise<Check> => {
    const d = await read();
    if (d.replaced) return { ok: false, why: tw("why.already") };
    return { ok: true, facts: factsOf("governor", next, d.governor), text: t("governorText", { next: addr(next) }) };
  };
  const toSend = (e: Entry) => async (): Promise<Check> => {
    const amount = await pc!.readContract({ ...c, functionName: "owed", args: [e.wallet] });
    return amount ? { ok: true, facts: factsOf("owed", e.wallet, amount), text: t("sendText", { amount: usdt(amount), name: `\u2068${e.name}\u2069` }) } : { ok: false, why: tw("why.already") };
  };

  return (
    <Card title={t("title")} hint={t("hint")}>
      <div className="flex flex-col gap-md" data-testid="money-charity">
        {s ? (
          <>
            {s.list.length ? <Entries list={s.list} /> : <Msg>{t("noList")}</Msg>}
            {s.list.map((e, i) => s.owed[i] ? (
              <ConfirmAction key={e.wallet} per={e.wallet} secondary label={t("send", { name: e.name })} check={toSend(e)} onDone={done} call={{ ...c, functionName: "claim", args: [e.wallet] }} />
            ) : null)}
            {s.pending.length ? (
              <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-md">
                <p className="text-sm font-medium text-danger">{t("announced", { date: date(s.pendingAt) })}</p>
                <Entries list={s.pending} />
              </div>
            ) : null}
            {s.list.length && s.free ? <ConfirmAction testid="charity-give" label={t("give")} check={toGive} onDone={done} call={{ ...c, functionName: "distribute", args: [] }} /> : null}
          </>
        ) : null}
        {mine ? (
          <div className="flex flex-col gap-md border-t border-border pt-md">
            <h3 className="text-sm font-semibold text-foreground">{t("newList")}</h3>
            {rows.map((r, i) => (
              <fieldset key={i} className="flex flex-col gap-sm rounded-md border border-border p-md">
                <Field label={t("name")}><input dir="auto" className={inputCls} value={r.name} onChange={(e) => edit(i, { name: e.target.value })} /></Field>
                <Field label={t("wallet")}><input dir="ltr" className={inputCls} placeholder="0x…" value={r.wallet} onChange={(e) => edit(i, { wallet: e.target.value.trim() })} /></Field>
                <Field label={t("share")}><input dir="ltr" inputMode="decimal" className={inputCls} value={r.percent} onChange={(e) => edit(i, { percent: e.target.value })} /></Field>
                {rows.length > 1 ? <button type="button" className={`${btn2Cls} min-h-[44px] self-start`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>{t("remove")}</button> : null}
              </fieldset>
            ))}
            {rows.length < 20 ? <button type="button" className={`${btn2Cls} min-h-[44px] self-start`} onClick={() => setRows([...rows, EMPTY])}>{t("addRow")}</button> : null}
            {!args ? <p className="text-xs text-muted">{t("rules")}</p> : null}
            <ConfirmAction testid="charity-propose" label={t("propose")} disabled={!args} check={toPropose} onDone={done}
              call={{ ...c, functionName: "proposeCharities", args: args ?? [] }} />
          </div>
        ) : null}
        {s ? (
          <div className="flex flex-col gap-md border-t border-border pt-md">
            <Address label={t("governor")} value={s.governor} />
            {mine && !s.replaced ? (
              <>
                <Field label={t("governorNew")}>
                  <input dir="ltr" className={inputCls} placeholder="0x…" value={next} onChange={(e) => setNext(e.target.value.trim())} />
                </Field>
                <ConfirmAction secondary testid="charity-governor" label={t("governorSet")} disabled={!usable(next)} check={toReplace} word={lastFour(next)} onDone={done}
                  call={{ ...c, functionName: "replaceGovernor", args: [next] }} />
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** CostTreasury.recordSacrifice: work or costs given without payment, as a public statement. */
export function UnpaidWorkCard() {
  const t = useTranslations("maintainer.money.unpaid");
  const a = useV1();
  const qc = useQueryClient();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const units = usdtInput(amount);
  const check = async (): Promise<Check> => ({ ok: true, facts: factsOf("unpaid", units, note), text: t("text", { amount: usdt(units!) }) });
  return (
    <Card title={t("title")} hint={t("hint")}>
      <div className="flex flex-col gap-md" data-testid="money-unpaid">
        <Field label={t("amount")}><input dir="ltr" inputMode="decimal" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label={t("note")}><input dir="auto" maxLength={200} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <ConfirmAction label={t("go")} disabled={!units || !note.trim()} check={check}
          call={{ address: a.costTreasury, abi: costTreasuryAbi, functionName: "recordSacrifice", args: [units, note.trim()] }}
          onDone={() => { setAmount(""); setNote(""); void qc.invalidateQueries({ queryKey: ["cost-treasury"] }); }} />
      </div>
    </Card>
  );
}
