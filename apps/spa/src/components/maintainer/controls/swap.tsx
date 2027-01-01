"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { parseAbi, type Hex } from "viem";
import { Card, Field, Msg, inputCls } from "@/components/v1d-ui";
import { costTreasuryAbi, paymasterAbi, swapAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { ConfirmAction } from "./confirm";
import { TREASURY_NOTICE_S, factsOf, isZero, lastFour, sameAddress, swapNow, usable, type Check } from "./rules";
import { Address, addr, coins, useChainNow, useWhen } from "./shared";

const priceAbi = parseAbi([
  "function priceRef() view returns (address)",
  "function minCelo(uint256 usdtAmount) view returns (uint256)",
]);
const ONE = 1_000_000n; // 1 USDT

/** Everything the app can find out about a swap contract before it is chosen. */
function useLookAt() {
  const a = useV1();
  const pc = usePublicClient();
  return async (swap: Hex) => {
    const [code, token, quote, usdt, ref] = await Promise.all([
      pc!.getCode({ address: swap }),
      pc!.readContract({ address: swap, abi: swapAbi, functionName: "usdt" }).catch(() => null),
      pc!.readContract({ address: swap, abi: swapAbi, functionName: "quoteUsdtToCelo", args: [ONE] }).catch(() => null),
      pc!.readContract({ address: a.costTreasury, abi: costTreasuryAbi, functionName: "usdt" }),
      pc!.readContract({ address: a.costTreasury, abi: priceAbi, functionName: "priceRef" }),
    ]);
    const least = isZero(ref) ? null : await pc!.readContract({ address: ref, abi: priceAbi, functionName: "minCelo", args: [ONE] }).catch(() => null);
    return { contract: !!code && code !== "0x", sameToken: token === null ? null : sameAddress(token, usdt), quote, least };
  };
}

/** What a candidate is, in words: the price it gives now against the least that is accepted. */
function Candidate({ swap }: { swap: string }) {
  const t = useTranslations("maintainer.controls.swap");
  const look = useLookAt();
  const q = useQuery({ queryKey: ["swap-candidate", swap], enabled: usable(swap), retry: 0, queryFn: () => look(swap as Hex) });
  if (!usable(swap) || !q.data) return null;
  const d = q.data;
  if (!d.contract) return <Msg tone="danger">{t("noContract")}</Msg>;
  if (d.sameToken === false) return <Msg tone="danger">{t("otherToken")}</Msg>;
  if (d.quote === null || d.least === null || d.sameToken === null) return <Msg tone="danger">{t("unknown")}</Msg>;
  const bad = d.quote < d.least;
  return <Msg tone={bad ? "danger" : "success"}>{t(bad ? "priceLow" : "priceOk", { gives: coins(d.quote), least: coins(d.least) })}</Msg>;
}

/** CostTreasury.proposeSwap (30 days' notice) and DovizirPaymaster.setTopUpSwap (at once). */
export function SwapCard() {
  const t = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const chainNow = useChainNow();
  const when = useWhen();
  const look = useLookAt();
  const [next, setNext] = useState("");
  const [topUp, setTopUp] = useState("");
  const c = { address: a.costTreasury, abi: costTreasuryAbi } as const;
  const p = { address: a.paymaster, abi: paymasterAbi } as const;
  const read = async () => {
    const [current, pending, pendingAt, topUpSwap, now] = await Promise.all([
      pc!.readContract({ ...c, functionName: "currentSwap" }),
      pc!.readContract({ ...c, functionName: "pendingSwap" }),
      pc!.readContract({ ...c, functionName: "pendingSwapAt" }),
      pc!.readContract({ ...p, functionName: "topUpSwap" }),
      chainNow(),
    ]);
    return { ...swapNow({ current, pending, pendingAt: Number(pendingAt) }, now), topUpSwap, now };
  };
  const s = useQuery({ queryKey: ["swap-provider"], enabled: !!pc && !isZero(a.costTreasury), refetchInterval: 30_000, queryFn: read }).data;
  const done = () => { setNext(""); setTopUp(""); void qc.invalidateQueries({ queryKey: ["swap-provider"] }); };
  const name = (x: string) => (isZero(x) ? t("swap.nobody") : addr(x));

  const vetted = async (swap: Hex): Promise<Check | null> => {
    const d = await look(swap);
    if (!d.contract) return { ok: false, why: t("swap.noContract") };
    return d.sameToken === false ? { ok: false, why: t("swap.otherToken") } : null;
  };
  const keeping = (d: Awaited<ReturnType<typeof read>>): Check =>
    d.next
      ? { ok: true, facts: factsOf("keep", d.inForce, d.next.address), text: t("swap.keepText", { now: name(d.inForce), next: name(d.next.address) }) }
      : { ok: false, why: t("why.already") };
  const toPropose = async (): Promise<Check> => {
    const [bad, d] = await Promise.all([vetted(next as Hex), read()]);
    if (bad) return bad;
    if (sameAddress(next, d.inForce)) return keeping(d); // drops an announced change
    return {
      ok: true,
      facts: factsOf("swap", next, d.inForce, d.next?.address, d.next?.at),
      text: t("swap.text", { next: name(next), now: name(d.inForce), date: when(d.now + TREASURY_NOTICE_S) }),
    };
  };
  const toKeep = async (): Promise<Check> => {
    const d = await read();
    return sameAddress(d.inForce, s?.inForce) ? keeping(d) : { ok: false, why: t("why.already") };
  };
  const toTopUp = async (): Promise<Check> => {
    const [bad, d] = await Promise.all([vetted(topUp as Hex), read()]);
    if (bad) return bad;
    if (sameAddress(topUp, d.topUpSwap)) return { ok: false, why: t("why.already") };
    return { ok: true, facts: factsOf("topup", topUp, d.topUpSwap), text: t("swap.topUpText", { next: name(topUp), now: name(d.topUpSwap) }) };
  };

  if (isZero(a.costTreasury)) return null;
  return (
    <>
      <Card title={t("swap.title")} hint={t("swap.hint")}>
        <div className="flex flex-col gap-md" data-testid="admin-swap">
          {s ? <Address label={t("swap.now")} value={s.inForce} none={t("swap.nobody")} /> : null}
          {s?.next ? (
            <>
              <Msg tone="danger">{t("swap.announced", { next: name(s.next.address), date: when(s.next.at) })}</Msg>
              <ConfirmAction key={`keep-${s.inForce}`} secondary testid="admin-swap-keep" label={t("swap.keep")} check={toKeep} onDone={done}
                call={{ ...c, functionName: "proposeSwap", args: [s.inForce] }} />
            </>
          ) : null}
          <Field label={t("swap.new")}>
            <input dir="ltr" className={inputCls} placeholder="0x…" data-testid="admin-swap-new" value={next} onChange={(e) => setNext(e.target.value.trim())} />
          </Field>
          <Candidate swap={next} />
          <ConfirmAction testid="admin-swap-set" label={t("swap.propose")} disabled={!usable(next)} check={toPropose} word={lastFour(next)} onDone={done}
            call={{ ...c, functionName: "proposeSwap", args: [next] }} />
        </div>
      </Card>
      <Card title={t("swap.topUpTitle")} hint={t("swap.topUpHint")}>
        <div className="flex flex-col gap-md" data-testid="admin-topup-swap">
          {s ? <Address label={t("swap.now")} value={s.topUpSwap} none={t("swap.nobody")} /> : null}
          <Field label={t("swap.new")}>
            <input dir="ltr" className={inputCls} placeholder="0x…" value={topUp} onChange={(e) => setTopUp(e.target.value.trim())} />
          </Field>
          <Candidate swap={topUp} />
          <ConfirmAction testid="admin-topup-swap-set" label={t("swap.topUpSet")} disabled={!usable(topUp)} check={toTopUp} word={lastFour(topUp)} onDone={done}
            call={{ ...p, functionName: "setTopUpSwap", args: [topUp] }} />
        </div>
      </Card>
    </>
  );
}
