"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { getChainId } from "@dovizir/sdk";
import type { Abi, Hex } from "viem";
import { Msg, TxStatus, btnCls, btn2Cls, inputCls } from "@/components/v1d-ui";
import { HoldButton } from "@/components/maintainer/hold-button";
import { scrub } from "@/lib/directory";
import { useTx } from "@/lib/v1d/use-v1d";
import { recheck, typedRight, type Check } from "./rules";

export interface Call { address: Hex; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint }

/** Every address in a call, whole: the sentence shortens them, and a short one can be imitated. */
const addressesIn = (args: readonly unknown[] = []): string[] =>
  args.flat().filter((x): x is string => typeof x === "string" && /^0x[0-9a-f]{40}$/i.test(x) && !/^0x0+$/.test(x));

/**
 * An action of the maintainer, in three steps: the chain is read and one
 * sentence says what will happen; the person holds the button (or types `word`);
 * the chain is read AGAIN, and only if nothing changed is the call tried
 * (simulated) and then signed. What is signed is what was on screen: the call
 * and its check are taken when the panel opens, not from the inputs later.
 *
 * One that was sent is not offered again until the chain says how it ended, also
 * after a reload (useTx).
 */
export function ConfirmAction({ label, testid, disabled, secondary, check, call, per = "", word, onDone }: {
  label: string;
  testid?: string;
  disabled?: boolean;
  secondary?: boolean;
  check: () => Promise<Check>;
  call: Call;
  /** Which claim, sarraf or wallet it is about, where each has its own button: one on its way holds back only its own. */
  per?: string;
  /** Typed instead of held: for what cannot be undone, or names an address. */
  word?: string;
  onDone?: () => void;
}) {
  const t = useTranslations("maintainer.controls.confirm");
  const { address } = useAccount();
  const pc = usePublicClient();
  const tx = useTx(`${call.address}.${call.functionName}.${per}`, onDone);
  const onItsWay = tx.state.status === "pending" && !!tx.state.hash;
  const [open, setOpen] = useState<{ shown: Check; check: () => Promise<Check>; call: Call; word?: string; changed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");

  async function read(f: () => Promise<Check>): Promise<Check> {
    try { return await f(); } catch { return { ok: false, why: t("unreadable") }; }
  }
  async function begin() {
    setBusy(true);
    setError(null);
    setTyped("");
    tx.reset();
    setOpen({ shown: await read(check), check, call, word });
    setBusy(false);
  }
  async function go() {
    if (!open || busy) return;
    setBusy(true);
    setError(null);
    const fresh = await read(open.check);
    if (recheck(open.shown, fresh) !== "send") {
      setTyped("");
      setOpen({ ...open, shown: fresh, changed: true });
      setBusy(false);
      return;
    }
    try {
      await pc!.simulateContract({ ...open.call, account: address } as never);
    } catch (e) {
      const err = e as { shortMessage?: string; message: string };
      setError(scrub(err.shortMessage ?? err.message).slice(0, 240));
      setBusy(false);
      return;
    }
    // The chain is named, so a wallet on another network refuses.
    const hash = await tx.send({ ...open.call, chainId: getChainId() });
    setBusy(false);
    if (hash) onDone?.();
  }

  // The panel's sentence was about the state before it was sent.
  useEffect(() => { if (onItsWay) setOpen(null); }, [onItsWay]);

  const shown = open?.shown;
  return (
    <div className="flex min-w-0 flex-col gap-sm">
      {onItsWay ? (
        <p className="text-sm font-semibold text-foreground" data-testid="confirm-sent">{label}</p>
      ) : !open ? (
        <button type="button" data-testid={testid} className={`${secondary ? btn2Cls : btnCls} min-h-[44px] self-start`} disabled={disabled || busy} onClick={begin}>
          {busy ? t("reading") : label}
        </button>
      ) : (
        <div className="flex flex-col gap-md rounded-md border-2 border-danger p-md" role="group" aria-label={label} data-testid="confirm-panel">
          <p className="text-sm font-semibold text-foreground">{label}</p>
          {open.changed && shown?.ok ? <Msg tone="danger">{t("changed")}</Msg> : null}
          {shown?.ok ? (
            <>
              <p className="text-sm leading-relaxed text-foreground" data-testid="confirm-text">{shown.text}</p>
              {addressesIn(open.call.args).map((x) => (
                <p key={x} dir="ltr" className="break-all text-balance rounded-sm bg-surface p-sm text-center font-mono text-xs text-foreground" data-testid="confirm-address">{x}</p>
              ))}
              {open.word ? (
                <form className="flex flex-col gap-sm" onSubmit={(e) => { e.preventDefault(); if (typedRight(typed, open.word!)) void go(); }}>
                  <label className="flex flex-col gap-xs text-xs text-muted">
                    <span>{t("typeWord", { word: open.word })}</span>
                    <input className={inputCls} data-testid="confirm-word" autoComplete="off" autoCapitalize="none" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
                  </label>
                  <button type="submit" data-testid="confirm-typed" className="min-h-[48px] rounded-md bg-danger px-lg py-sm text-sm font-semibold text-white disabled:opacity-50" disabled={busy || !typedRight(typed, open.word)}>
                    {label}
                  </button>
                </form>
              ) : (
                <HoldButton label={label} danger disabled={busy} onHeld={() => void go()} />
              )}
            </>
          ) : (
            <Msg tone="danger">{shown && !shown.ok ? shown.why : ""}</Msg>
          )}
          {error ? <p dir="auto" className="break-words text-xs text-danger" data-testid="confirm-error">{t("refused")} {error}</p> : null}
          <button type="button" data-testid="confirm-cancel" className={`${btn2Cls} min-h-[44px]`} disabled={busy} onClick={() => { setOpen(null); setError(null); tx.reset(); }}>
            {t("cancel")}
          </button>
        </div>
      )}
      <TxStatus state={tx.state} />
    </div>
  );
}
