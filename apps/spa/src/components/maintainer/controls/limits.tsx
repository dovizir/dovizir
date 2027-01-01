"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, Field, Row, inputCls } from "@/components/v1d-ui";
import { guardAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "./confirm";
import { NO_LIMIT, factsOf, limitValue, usable, type Check, type LimitChoice } from "./rules";
import { useCapText, usdt, whoIs } from "./shared";

type Kind = "wallet" | "sarraf";

/** ProtocolGuard limits: the two defaults, or one account's own. */
export function LimitsCard() {
  const t = useTranslations("maintainer.controls");
  const tv = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const capText = useCapText();
  const [kind, setKind] = useState<Kind>("wallet");
  const [who, setWho] = useState("");
  const [choice, setChoice] = useState<LimitChoice>("amount");
  const [input, setInput] = useState("");
  const g = { address: a.protocolGuard, abi: guardAbi } as const;
  const one = usable(who) ? (who as Hex) : null;
  const readDefaults = () => Promise.all([
    pc!.readContract({ ...g, functionName: "defaultWalletCap" }),
    pc!.readContract({ ...g, functionName: "defaultSarrafCap" }),
  ]);
  const readOne = (k: Kind, w: Hex) => pc!.readContract({ ...g, functionName: k === "wallet" ? "walletCapOf" : "sarrafCapOf", args: [w] });
  const defaults = useQuery({ queryKey: ["limits"], enabled: !!pc, refetchInterval: 30_000, queryFn: readDefaults }).data;
  const own = useQuery({ queryKey: ["limits", kind, one], enabled: !!pc && !!one, queryFn: () => readOne(kind, one!) }).data;

  const value = limitValue(choice, input, !!one);
  const ready = value !== null && (who === "" || !!one);
  const check = async (): Promise<Check> => {
    const [w, s] = await readDefaults();
    const now = one ? await readOne(kind, one) : kind === "wallet" ? w : s;
    if (value === now && choice !== "default") return { ok: false, why: t("why.already") };
    const facts = factsOf(kind, one, value, now, w, s);
    const name = one ? (kind === "sarraf" ? await whoIs(one) : `\u2066${one.slice(0, 6)}…${one.slice(-4)}\u2069`) : "";
    const back = kind === "wallet" ? w : s;
    if (choice === "default") return { ok: true, facts, text: t("limits.oneDefault", { who: name, amount: capText(back) }) };
    if (value === NO_LIMIT) return { ok: true, facts, text: one ? t("limits.oneNone", { who: name }) : t(`limits.${kind}None`) };
    return { ok: true, facts, text: one ? t(`limits.${kind}One`, { who: name, amount: usdt(value!) }) : t(`limits.${kind}All`, { amount: usdt(value!) }) };
  };
  const fn = one ? (kind === "wallet" ? "setWalletCap" : "setSarrafCap") : kind === "wallet" ? "setDefaultWalletCap" : "setDefaultSarrafCap";

  return (
    <Card title={tv("capsTitle")} hint={t("limits.hint")}>
      <div className="flex flex-col gap-md" data-testid="admin-limits">
        <div>
          <Row label={tv("defaultWalletCap")} value={defaults ? <bdi>{capText(defaults[0])}</bdi> : "…"} />
          <Row label={tv("defaultSarrafCap")} value={defaults ? <bdi>{capText(defaults[1])}</bdi> : "…"} />
        </div>
        <Field label={t("limits.kind")}>
          <select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="wallet">{tv("capWallet")}</option>
            <option value="sarraf">{tv("capSarraf")}</option>
          </select>
        </Field>
        <Field label={t("limits.who")}>
          <input dir="ltr" className={inputCls} placeholder="0x…" value={who} onChange={(e) => { setWho(e.target.value.trim()); if (!e.target.value.trim() && choice === "default") setChoice("amount"); }} />
        </Field>
        {own !== undefined ? <p className="text-xs text-muted">{tv("currentCap")}: <bdi>{capText(own)}</bdi></p> : null}
        <Field label={t("limits.choice")}>
          <select className={inputCls} value={choice} onChange={(e) => setChoice(e.target.value as LimitChoice)}>
            <option value="amount">{t("limits.amount")}</option>
            <option value="none">{tv("noLimit")}</option>
            {one ? <option value="default">{t("limits.default")}</option> : null}
          </select>
        </Field>
        {choice === "amount" ? (
          <Field label={tv("newCap")}>
            <input dir="ltr" inputMode="decimal" className={inputCls} value={input} onChange={(e) => setInput(e.target.value)} />
          </Field>
        ) : null}
        <ConfirmAction testid="admin-limit-set" label={tv("set")} disabled={!ready} check={check}
          call={{ ...g, functionName: fn, args: one ? [one, value] : [value] }}
          onDone={() => { setInput(""); for (const k of ["limits", "v1d-admin"]) void qc.invalidateQueries({ queryKey: [k] }); }} />
      </div>
    </Card>
  );
}
