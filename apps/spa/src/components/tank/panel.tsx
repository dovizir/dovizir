"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { formatUnits, parseUnits } from "viem";
import { getChain, MIN_FUEL_USDT, readPaymasterCaps } from "@dovizir/sdk";
import { Card, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { AddFromTron } from "@/components/tank/tron-add";
import { peekCredential } from "@/lib/embedded/passkey";
import { sendBatch, sendFuel } from "@/lib/embedded/send";
import { erc20Abi } from "@/lib/v1d/abi";
import { fmt6, useV1 } from "@/lib/v1d/use-v1d";
import { formatNative } from "@/lib/v1d/desk-math";
import { sponsorMessage, unconfirmed, wentBefore } from "@/lib/embedded/sponsor-message";
import { BAD_PRICE, NO_PRICE, takeBackCalls, takeBackMinimum } from "@/lib/tank/price";
import { useTank } from "@/lib/tank/use-tank";
import { scrub } from "@/lib/directory";

/** What a desk starts with in the amount box (USDT). */
const DEFAULT_ADD = "5";

/** A left-to-right isolate: an amount keeps its order inside RTL text. */
const ltr = (s: string) => `⁦${s}⁩`;

type Status = { kind: "idle" } | { kind: "busy" } | { kind: "ok"; text: string } | { kind: "error"; text: string };

/**
 * The desk's network-fee balance: what it is worth, about how many payments it
 * covers, adding to it from USDT (held here or brought over from Tron) and
 * taking it back as USDT.
 */
export function TankPanel() {
  const t = useTranslations("tank");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const { address } = useAccount();
  const tank = useTank(address).data;
  const usdt = useQuery({
    queryKey: ["tank-usdt", address],
    enabled: !!address && !!pc,
    refetchInterval: 10_000,
    queryFn: () => pc!.readContract({ address: a.usdt, abi: erc20Abi, functionName: "balanceOf", args: [address!] }),
  }).data;
  const [amount, setAmount] = useState(DEFAULT_ADD);
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  if (!address || !tank) return null;
  let value = 0n;
  try {
    value = amount ? parseUnits(amount, 6) : 0n;
  } catch {
    /* half-typed */
  }
  // Adding and taking back are signed by the desk's phone account.
  const hasPhone = !!peekCredential();
  const coin = getChain().nativeCurrency.symbol;
  const busy = status.kind === "busy";
  const refresh = () => {
    for (const k of ["tank", "tank-usdt", "v1d-sarraf"]) void qc.invalidateQueries({ queryKey: [k] });
  };

  async function run(done: string, failed: string, action: () => Promise<unknown>) {
    setStatus({ kind: "busy" });
    try {
      await action();
      setStatus({ kind: "ok", text: done });
    } catch (e) {
      const why = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
      const text =
        why === "top-up-failed" ? failed
        : why === BAD_PRICE ? t("badPrice")
        : why === NO_PRICE ? t("unavailable")
        : unconfirmed(e) ? sponsorMessage("unconfirmed") // it may have gone through
        : wentBefore(e) ? sponsorMessage("earlier")
        : `${t("error")} ${scrub(why).slice(0, 160)}`;
      setStatus({ kind: "error", text });
    }
    refresh();
  }

  const add = () => run(t("added"), t("failed"), () => sendFuel(value));

  const takeBack = () =>
    run(t("withdrawn"), t("error"), async () => {
      setConfirming(false);
      // Less than the whole balance comes back: this step's own fee is held
      // from it first, so the minimum is set on what surely remains.
      const { maxCostPerOp } = await readPaymasterCaps(pc!, a.paymaster);
      const [least, held] = await Promise.all([
        takeBackMinimum(pc!, tank!.swap!, tank!.withdrawable, maxCostPerOp!),
        pc!.readContract({ address: a.usdt, abi: erc20Abi, functionName: "balanceOf", args: [address!] }),
      ]);
      await sendBatch(takeBackCalls({ paymaster: a.paymaster, swap: tank!.swap!, usdt: a.usdt, me: address!, held, least }), "tank.take-back");
    });

  const level = tank.level;
  return (
    <div id="fuel">
      <Card title={t("title")} hint={t("hint")}>
        <div className="flex flex-wrap items-baseline justify-between gap-sm">
          <span className="font-heading text-2xl font-bold text-foreground" data-testid="tank-value">
            {tank.value === null ? "—" : t("value", { value: ltr(fmt6(tank.value)) })}
          </span>
          {level !== "ok" ? (
            <span className={`rounded-pill px-sm py-[2px] text-xs font-semibold text-white ${level === "empty" ? "bg-danger" : "bg-warning"}`}>
              {level === "empty" ? t("badgeEmpty") : t("badgeLow")}
            </span>
          ) : null}
        </div>
        <p className="mt-xs text-sm font-medium text-foreground" data-testid="tank-left">
          {t("left", { n: tank.payments })}
        </p>
        {tank.locked > 0n && tank.lockedValue !== null ? (
          <p className="mt-xs text-xs text-muted" data-testid="tank-locked">
            {t("locked", { value: ltr(`${fmt6(tank.lockedValue)} USDT`) })}
          </p>
        ) : null}
        {level !== "ok" ? (
          <div className="mt-sm" data-testid="tank-warning">
            <Msg tone="danger">{level === "empty" ? t("empty") : t("low")}</Msg>
          </div>
        ) : null}
        <details className="mt-sm text-xs text-muted">
          <summary className="cursor-pointer">{t("details")}</summary>
          <p className="mt-xs">{t("detail", { celo: ltr(`${formatNative(tank.balance)} ${coin}`) })}</p>
        </details>

        {tank.swap === null ? (
          <p className="mt-md text-xs text-muted">{t("unavailable")}</p>
        ) : !hasPhone ? (
          <p className="mt-md text-xs text-muted">{t("needsPhone")}</p>
        ) : (
          <div className="mt-lg border-t border-border pt-md">
            <label className="flex flex-col gap-xs">
              <span className="text-xs font-medium text-muted">{t("amount")}</span>
              <input
                dir="ltr"
                inputMode="decimal"
                className={inputCls}
                data-testid="tank-amount"
                value={amount}
                onChange={(e) => {
                  if (/^\d*\.?\d{0,6}$/.test(e.target.value)) setAmount(e.target.value);
                }}
              />
            </label>
            <p className="mt-xs text-xs text-muted">{t("have", { amount: ltr(`${fmt6(usdt ?? 0n)} USDT`) })}</p>
            <button
              type="button"
              className={`${btnCls} mt-sm w-full`}
              data-testid="tank-add"
              disabled={busy || value < MIN_FUEL_USDT || usdt === undefined || value > usdt}
              onClick={add}
            >
              {busy ? t("busy") : t("add")}
            </button>
            <p className="mt-xs text-xs text-muted">
              {usdt !== undefined && usdt < MIN_FUEL_USDT
                ? t("needUsdt", { min: ltr(formatUnits(MIN_FUEL_USDT, 6)) })
                : t("twice")}
            </p>
            {tank.withdrawable > 0n ? (
              confirming ? (
                <div className="mt-md rounded-md bg-surface-alt p-md">
                  <p className="text-xs text-foreground">{t("withdrawConfirm")}</p>
                  <div className="mt-sm flex gap-sm">
                    <button type="button" className={btnCls} disabled={busy} data-testid="tank-withdraw-yes" onClick={takeBack}>
                      {t("withdraw")}
                    </button>
                    <button type="button" className={btn2Cls} onClick={() => setConfirming(false)}>
                      {t("cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className={`${btn2Cls} mt-md w-full`} disabled={busy} data-testid="tank-withdraw" onClick={() => setConfirming(true)}>
                  {t("withdraw")}
                </button>
              )
            ) : null}
          </div>
        )}
        {status.kind === "ok" || status.kind === "error" ? (
          <p className={`mt-sm text-xs ${status.kind === "ok" ? "text-success" : "text-danger"}`} dir="auto" data-testid="tank-status">
            {status.text}
          </p>
        ) : null}
        <AddFromTron account={address} />
      </Card>
    </div>
  );
}
