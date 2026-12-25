"use client";

import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslations } from "next-intl";
import { useAccount, useWriteContract } from "wagmi";
import { formatIou, iouTokenAbi, parseIou, trancheId } from "@dovizir/sdk";
import { AmountField } from "@/components/amount-field";
import { V1cScanner } from "@/components/v1c-scanner";
import { V1hConfirmPayment } from "@/components/v1h-confirm-payment";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { useIouBalance } from "@/lib/hooks/use-iou-balance";
import { useMySarraf, useResolveTarget } from "@/lib/v1c/hooks";
import { parsePayInput } from "@/lib/v1c/pay-link";
import { rememberPaid, type Paid } from "@/lib/v1h/recipient";

/** v1 pay: to = @handle or address, optional amount/memo (prefilled from the link). */
export function V1cPay({ initial }: { initial: { to: string; amount: string; memo: string } }) {
  const t = useTranslations("v1c");
  const { isConnected, address } = useAccount();
  const { addresses } = useAddresses();
  const { total, byTranche } = useIouBalance();
  const sarraf = useMySarraf();
  const { writeContractAsync } = useWriteContract();
  const [to, setTo] = useState(initial.to);
  const [amount, setAmount] = useState(initial.amount);
  const [memo, setMemo] = useState(initial.memo);
  const [scanning, setScanning] = useState(false);
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "error">("idle");
  const resolved = useResolveTarget(to);
  // What the person is being asked to confirm, frozen: a later re-resolve of
  // the handle cannot change where the money goes.
  const [confirming, setConfirming] = useState<{ address: `0x${string}`; typedHandle: string; amount: bigint } | null>(null);

  const amt = (() => {
    try {
      return amount ? parseIou(amount) : 0n;
    } catch {
      return 0n;
    }
  })();
  const insufficient = amt > total;
  const canPay = isConnected && resolved.state === "found" && amt > 0n && !insufficient && status !== "busy";

  const onScan = useCallback((text: string) => {
    const p = parsePayInput(text);
    setTo(p.to);
    if (p.amount) setAmount(p.amount);
    if (p.memo) setMemo(p.memo);
    setScanning(false);
  }, []);

  useEffect(() => {
    setStatus("idle");
    setConfirming(null);
  }, [to, amount]);

  function review() {
    if (!resolved.address) return;
    const v = to.trim();
    setConfirming({ address: resolved.address as `0x${string}`, typedHandle: v.startsWith("@") ? v.slice(1).toLowerCase() : "", amount: amt });
  }

  async function pay(recipient: Paid) {
    if (!confirming || !address) return;
    const { address: dest, amount: value } = confirming;
    setConfirming(null);
    setStatus("busy");
    try {
      // v1: one sarraf, so the user's tranche is their sarraf's; fall back to the largest held tranche.
      const id = sarraf ? trancheId(sarraf) : byTranche[0]?.id;
      if (id === undefined) throw new Error("no tranche");
      await writeContractAsync({
        address: addresses.iouToken,
        abi: iouTokenAbi,
        functionName: "safeTransferFrom",
        args: [address, dest, id, value, "0x"],
      });
      rememberPaid(address, recipient);
      setStatus("done");
    } catch {
      setStatus("error");
    }
  }

  if (status === "done") {
    return (
      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl text-center shadow-card">
        <p className="text-lg font-bold text-success">{t("paid")}</p>
        <p className="text-sm text-foreground" dir="ltr">{formatIou(amt)} → {to}</p>
        <Link to="/" className="text-sm text-primary">{t("backHome")}</Link>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-lg rounded-lg bg-surface p-xl shadow-card">
      <h1 className="text-xl font-medium text-foreground">{t("payTitle")}</h1>
      <div>
        <label htmlFor="v1c-to" className="mb-xs block text-sm font-medium text-muted">{t("payTo")}</label>
        <input
          id="v1c-to"
          dir="ltr"
          value={to}
          onChange={(e) => {
            const v = e.target.value;
            if (/^https?:\/\/|^\/pay\?/i.test(v.trim())) onScan(v);
            else setTo(v);
          }}
          placeholder="@handle / 0x…"
          className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none placeholder:text-muted focus:border-focus"
        />
        {resolved.state === "resolving" && <p className="mt-xs text-xs text-muted">…</p>}
        {resolved.state === "notFound" && <p className="mt-xs text-xs text-danger">{t("handleNotFound")}</p>}
        {resolved.state === "found" && resolved.address && (
          <p className="mt-xs text-xs text-accent" dir="ltr">✓ {resolved.address.slice(0, 10)}…{resolved.address.slice(-6)}</p>
        )}
        {to.trim() && resolved.state === "idle" && <p className="mt-xs text-xs text-danger">{t("badRecipient")}</p>}
      </div>
      {scanning ? (
        <V1cScanner onResult={onScan} onClose={() => setScanning(false)} />
      ) : (
        <button type="button" onClick={() => setScanning(true)} className="rounded-pill border border-primary py-sm text-sm font-medium text-primary">
          {t("scanQr")}
        </button>
      )}
      <AmountField value={amount} onChange={setAmount} id="v1c-amount" />
      {insufficient && <p className="text-xs text-danger">{t("insufficient")}</p>}
      {memo && (
        <p className="rounded-md bg-surface-alt p-md text-sm text-foreground">
          <span className="text-muted">{t("memo")}: </span>{memo}
        </p>
      )}
      {status === "error" && <p className="text-sm text-danger">{t("payFailed")}</p>}
      <button
        type="button"
        onClick={review}
        disabled={!canPay}
        className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
      >
        {status === "busy" ? "…" : t("payNow")}
      </button>
      {confirming && address && (
        <V1hConfirmPayment me={address} {...confirming} memo={memo} onCancel={() => setConfirming(null)} onConfirm={pay} />
      )}
    </section>
  );
}
