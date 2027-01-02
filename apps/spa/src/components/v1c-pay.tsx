"use client";

import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslations } from "next-intl";
import { useAccount, useWriteContract } from "wagmi";
import { formatIou, iouTokenAbi, MIN_SEALED_AMOUNT, parseIou, trancheId } from "@dovizir/sdk";
import { AmountField } from "@/components/amount-field";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { V1cScanner } from "@/components/v1c-scanner";
import { V1hConfirmPayment } from "@/components/v1h-confirm-payment";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { useIouBalance } from "@/lib/hooks/use-iou-balance";
import { useMySarraf } from "@/lib/v1c/hooks";
import { classifyRecipient, DirectoryError, useResolve, useSeal, type DirectoryProblem, type Recipient } from "@/lib/directory";
import { parsePayInput } from "@/lib/v1c/pay-link";
import { rememberPaid, type Paid } from "@/lib/v1h/recipient";
import { SEALED_PAY, SEALED_PAY_ADDRESS } from "@/lib/sealed/flag";
import { addSealed, loadSealed, type SealedItem } from "@/lib/sealed/pending";
import { pendingAction, sendAs } from "@/lib/embedded/pending";
import { finish } from "@/lib/embedded/send";
import { useSealed } from "@/lib/sealed/use-sealed";
import { unconfirmed, wentBefore } from "@/lib/embedded/sponsor-message";
import { SealedPayments } from "@/components/sealed-payment";

const HAS_ADDRESS = /0x[0-9a-fA-F]{40}/;

/** v1 pay: to = @handle, phone, email or ~token, optional amount/memo (prefilled from the link). */
export function V1cPay({ initial }: { initial: { to: string; amount: string; memo: string } }) {
  const t = useTranslations("v1c");
  const tx = useTranslations("v1d");
  const { isConnected, address } = useAccount();
  const { addresses } = useAddresses();
  const { total, byTranche } = useIouBalance();
  const sarraf = useMySarraf();
  const { writeContractAsync } = useWriteContract();
  // An old link or QR that carries an address is not shown, and cannot be paid.
  const [oldLink, setOldLink] = useState(() => HAS_ADDRESS.test(initial.to));
  const [to, setTo] = useState(() => (HAS_ADDRESS.test(initial.to) ? "" : initial.to));
  const [amount, setAmount] = useState(initial.amount);
  const [memo, setMemo] = useState(initial.memo);
  const [scanning, setScanning] = useState(false);
  const [status, setStatus] = useState<"idle" | "looking" | "busy" | "sealed" | "unsure" | "before" | "done" | "error">("idle");
  const resolve = useResolve();
  const askSeal = useSeal();
  const sealed = useSealed();
  const [sent, setSent] = useState<SealedItem | null>(null);
  const target = classifyRecipient(to);
  const [problem, setProblem] = useState<DirectoryProblem | "tooSmall" | null>(null);
  const [paidTo, setPaidTo] = useState("");
  // What the person is being asked to confirm, frozen. If the handle moves
  // before the payment is sealed, its `ref` no longer fits and nothing is sent.
  const [confirming, setConfirming] = useState<{ q: string; recipient: Recipient; amount: bigint } | null>(null);

  const amt = (() => {
    try {
      return amount ? parseIou(amount) : 0n;
    } catch {
      return 0n;
    }
  })();
  const insufficient = amt > total;
  const blocked = useRecipientBlocked(confirming?.recipient.account, confirming?.amount ?? 0n);
  const named = target.kind !== "empty" && target.kind !== "invalid";
  const canPay = isConnected && named && amt > 0n && !insufficient && status !== "busy" && status !== "looking";

  const onScan = useCallback((text: string) => {
    const p = parsePayInput(text);
    const old = HAS_ADDRESS.test(p.to);
    setOldLink(old);
    setTo(old ? "" : p.to);
    if (p.amount) setAmount(p.amount);
    if (p.memo) setMemo(p.memo);
    setScanning(false);
  }, []);

  useEffect(() => {
    setStatus("idle");
    setConfirming(null);
    setProblem(null);
  }, [to, amount]);

  async function review() {
    if (target.kind === "empty" || target.kind === "invalid") return;
    setStatus("looking");
    setProblem(null);
    try {
      const recipient = await resolve(target.q);
      if (!recipient.account && !SEALED_PAY) setProblem("unavailable");
      else if (!recipient.account && amt < MIN_SEALED_AMOUNT) setProblem("tooSmall");
      else setConfirming({ q: target.q, recipient, amount: amt });
      setStatus("idle");
    } catch (e) {
      setProblem(e instanceof DirectoryError ? e.problem : "unavailable");
      setStatus("idle");
    }
  }

  async function pay(recipient: Paid) {
    if (!confirming || !address) return;
    const { q, recipient: to, amount: value } = confirming;
    setConfirming(null);
    setStatus("busy");
    setSent(null);
    try {
      // v1: one sarraf, so the user's tranche is their sarraf's; fall back to the largest held tranche.
      const id = sarraf ? trancheId(sarraf) : byTranche[0]?.id;
      if (id === undefined) throw new Error("no tranche");
      setPaidTo(recipient.handle ? `@${recipient.handle}` : "");
      const request = (dest: `0x${string}`, data: `0x${string}`) =>
        ({ address: addresses.iouToken, abi: iouTokenAbi, functionName: "safeTransferFrom", args: [address, dest, id, value, data] }) as const;
      if (to.account) {
        await writeContractAsync(request(to.account, "0x"));
        rememberPaid(address, recipient);
        setStatus("done");
        return;
      }
      // Every seal is new, so the same payment made again is known by its recipient and amount.
      const action = `sealed.${address}.${to.ref}.${id}.${value}`;
      const earlier = pendingAction(address, action);
      if (earlier) {
        const item = loadSealed(address).find((x) => x.seal === earlier.note) ?? null;
        setSent(item);
        if (await finish(address, earlier, { again: true })) {
          setStatus("sealed");
          void sealed.refetch();
          return;
        }
        setSent(null);
      }
      const seal = await askSeal({ q, ref: to.ref, id, amount: value });
      const item: SealedItem = { seal, id: id.toString(), amount: value.toString(), ...recipient, at: Math.floor(Date.now() / 1000) };
      // Kept before the money leaves: whatever happens next, it can be taken back.
      addSealed(address, item);
      setSent(item);
      const sealedRequest = request(SEALED_PAY_ADDRESS, seal);
      await sendAs(sealedRequest, { action, note: seal }, () => writeContractAsync(sealedRequest));
      setStatus("sealed");
      void sealed.refetch();
    } catch (e) {
      if (e instanceof DirectoryError) {
        setProblem(e.problem);
        setStatus("idle");
        // It may have gone through: "failed, try again" would make the person pay twice.
      } else setStatus(unconfirmed(e) ? "unsure" : wentBefore(e) ? "before" : "error");
    }
  }

  // Arrived = the contract said so, and it is off this phone's list.
  const arrived = (status === "sealed" || status === "unsure") && !!sent && sealed.rows.some((r) => r.item.seal === sent.seal && r.status.kind === "delivered");
  useEffect(() => {
    if (arrived) setStatus("done");
  }, [arrived]);
  if (status === "sealed") {
    return (
      <div className="flex flex-col gap-md">
        <SealedPayments sending />
        <Link to="/" className="text-center text-sm text-primary">{t("backHome")}</Link>
      </div>
    );
  }
  if (status === "unsure") {
    return (
      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card" data-testid="pay-unsure">
        <p role="alert" className="text-sm text-danger">{tx("txUnknown")}</p>
        <p className="text-sm text-foreground" dir="ltr">{formatIou(amt)}{paidTo ? ` → ${paidTo}` : ""}</p>
        {sent && <SealedPayments sending />}
        <Link to="/" className="text-center text-sm text-primary">{t("backHome")}</Link>
      </section>
    );
  }
  if (status === "done") {
    return (
      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl text-center shadow-card">
        <p className="text-lg font-bold text-success">{t("paid")}</p>
        <p className="text-sm text-foreground" dir="ltr">{formatIou(amt)}{paidTo ? ` → ${paidTo}` : ""}</p>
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
            else {
              setOldLink(false);
              setTo(v);
            }
          }}
          placeholder={t("payToPlaceholder")}
          className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none placeholder:text-muted focus:border-focus"
        />
        {problem && <p role="alert" className="mt-xs text-xs text-danger">{t(`lookup_${problem}`)}</p>}
        {(target.kind === "invalid" || oldLink) && <p className="mt-xs text-xs text-danger">{t("badRecipient")}</p>}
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
      {status === "before" && <p role="status" data-testid="pay-before" className="text-sm text-foreground">{tx("earlierWent")}</p>}
      {blocked && <RecipientBlockedNote />}
      <button
        type="button"
        onClick={review}
        disabled={!canPay}
        className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
      >
        {status === "busy" || status === "looking" ? "…" : t("payNow")}
      </button>
      {confirming && address && !blocked && (
        <V1hConfirmPayment me={address} {...confirming} memo={memo} onCancel={() => setConfirming(null)} onConfirm={pay} />
      )}
    </section>
  );
}
