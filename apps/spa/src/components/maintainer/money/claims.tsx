"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { keccak256, type Hex } from "viem";
import { Card, Field, inputCls } from "@/components/v1d-ui";
import { ClaimList, useCostClaims, useRefreshClaims, type Claim } from "@/components/desk/cost-claims";
import { useCostTreasury } from "@/components/desk/issuance-fee";
import { costTreasuryAbi } from "@/lib/v1d/abi";
import { MAX_CLAIM_TEXT, claimStatus, safeLink } from "@/lib/v1d/claims";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "../controls/confirm";
import { CLAIM_WAIT_S, MAX_OPEN_CLAIMS, factsOf, nextFilingAt, usdtInput, type Check } from "../controls/rules";
import { addr, usdt, useChainNow, useRole, useWhen } from "../controls/shared";

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** CostTreasury claims: file a cost, give one up, pay what was approved, turn voting on. */
export function CostClaimsAdmin() {
  const t = useTranslations("claims");
  const tm = useTranslations("maintainer.money.claims");
  const tw = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const { address } = useRole();
  const chainNow = useChainNow();
  const when = useWhen();
  const refresh = useRefreshClaims();
  const q = useCostClaims();
  const [amount, setAmount] = useState("");
  const [link, setLink] = useState("");
  const [note, setNote] = useState("");
  const [hash, setHash] = useState<Hex | null>(null);
  const [files, setFiles] = useState(0); // a new key empties the file input
  const c = { address: a.costTreasury, abi: costTreasuryAbi } as const;
  const units = usdtInput(amount);
  const ready = units !== null && units > 0n && hash !== null && safeLink(link) !== null && bytes(link) <= MAX_CLAIM_TEXT && bytes(note) <= MAX_CLAIM_TEXT;
  const owed = (useCostTreasury().data?.due ?? 0n) > 0n; // also of claims older than the list shows

  const toFile = async (): Promise<Check> => {
    const [count, voting, now] = await Promise.all([
      pc!.readContract({ ...c, functionName: "claimCount" }), pc!.readContract({ ...c, functionName: "votingEnabled" }), chainNow(),
    ]);
    const n = Number(count);
    const last = await Promise.all(Array.from({ length: Math.min(n, MAX_OPEN_CLAIMS) }, (_, i) =>
      pc!.readContract({ ...c, functionName: "claimAt", args: [BigInt(n - Math.min(n, MAX_OPEN_CLAIMS) + i)] })));
    const next = nextFilingAt(last.map((x) => Number(x.filedAt)), now);
    if (next) return { ok: false, why: tm("tooMany", { n: MAX_OPEN_CLAIMS, date: when(next) }) };
    return { ok: true, facts: factsOf("file", units, hash, link, note, voting), text: tm(voting ? "fileVote" : "file", { amount: usdt(units!), date: when(now + CLAIM_WAIT_S) }) };
  };
  const toPay = async (): Promise<Check> => {
    const [due, funds] = await Promise.all([pc!.readContract({ ...c, functionName: "claimsDue" }), pc!.readContract({ ...c, functionName: "funds" })]);
    const part = due < funds ? due : funds;
    if (!due) return { ok: false, why: tw("why.already") };
    if (!part) return { ok: false, why: tm("empty") };
    return { ok: true, facts: factsOf("pay", due, part), text: part === due ? tm("pay", { amount: usdt(part), who: addr(address ?? "") }) : tm("payPart", { amount: usdt(part), who: addr(address ?? ""), left: usdt(due - part) }) };
  };
  const toWithdraw = (x: Claim) => async (): Promise<Check> => {
    const [now, rejected, at] = await Promise.all([
      pc!.readContract({ ...c, functionName: "claimAt", args: [x.id] }), pc!.readContract({ ...c, functionName: "isRejected", args: [x.id] }), chainNow(),
    ]);
    const status = claimStatus(now, rejected, at);
    if (status !== "voting" && status !== "owed") return { ok: false, why: tw("why.already") };
    return { ok: true, facts: factsOf("withdraw", x.id, now.paid, status), text: tm("withdraw", { n: String(x.id + 1n), amount: usdt(now.amount - now.paid) }) };
  };
  const toVoting = async (): Promise<Check> =>
    (await pc!.readContract({ ...c, functionName: "votingEnabled" })) ? { ok: false, why: tw("why.already") } : { ok: true, facts: "voting", text: tm("voting") };

  return (
    <Card title={t("title")} hint={t("adminHint")}>
      <div data-testid="admin-cost-claims" className="flex flex-col gap-md">
        {owed ? (
          <ConfirmAction testid="claim-pay" label={t("pay")} check={toPay} call={{ ...c, functionName: "payClaims", args: [] }} onDone={refresh} />
        ) : null}
        {q.data ? (
          <ClaimList claims={q.data.claims} action={(x) =>
            x.status === "voting" || x.status === "owed" ? (
              <div className="mt-sm">
                <ConfirmAction per={String(x.id)} secondary testid="claim-withdraw" label={t("withdraw")} check={toWithdraw(x)} call={{ ...c, functionName: "withdrawClaim", args: [x.id] }} onDone={refresh} />
              </div>
            ) : null} />
        ) : null}
        <h3 className="border-t border-border pt-md text-sm font-semibold text-foreground">{tm("new")}</h3>
        <Field label={t("amount")}>
          <input dir="ltr" inputMode="decimal" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="claim-amount" />
        </Field>
        <Field label={t("file")}>
          <input key={files} type="file" className={inputCls} data-testid="claim-file"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              setHash(f ? keccak256(new Uint8Array(await f.arrayBuffer())) : null);
            }} />
        </Field>
        {hash ? <p className="text-xs text-muted">{t("fingerprint")} <span dir="ltr" className="break-all">{hash}</span></p> : null}
        <Field label={t("link")}>
          <input dir="ltr" type="url" className={inputCls} placeholder="https://" value={link} onChange={(e) => setLink(e.target.value)} data-testid="claim-link" />
        </Field>
        <Field label={t("note")}>
          <input dir="auto" className={inputCls} maxLength={MAX_CLAIM_TEXT} value={note} onChange={(e) => setNote(e.target.value)} data-testid="claim-note" />
        </Field>
        <ConfirmAction testid="claim-submit" label={t("fileButton")} disabled={!ready} check={toFile}
          call={{ ...c, functionName: "fileClaim", args: [units, hash, link, note] }}
          onDone={() => { setAmount(""); setLink(""); setNote(""); setHash(null); setFiles(files + 1); refresh(); }} />
        {q.data && !q.data.voting ? (
          <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-md text-xs">
            <p className="text-muted">{t("voteOff")}</p>
            <ConfirmAction secondary testid="claim-enable-voting" label={t("enableVoting")} check={toVoting} word={tw("confirm.word")}
              call={{ ...c, functionName: "enableVoting", args: [] }} onDone={refresh} />
          </div>
        ) : null}
      </div>
    </Card>
  );
}
