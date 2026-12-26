"use client";

import { useTank } from "@/lib/tank/use-tank";
import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { encodeAbiParameters, encodeFunctionData, parseAbi, type Address } from "viem";
import { BACKUP_KIND, recoveryModuleAbi } from "@dovizir/sdk";
import { FullScreen } from "@/components/v1h-full-screen";
import { Method, danger, input, outline, primary, useAction } from "./ui";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { sendBatch, type Call } from "@/lib/embedded/send";
import { newWords, tidyWords, wordsAccount, wordsProof } from "@/lib/recovery/keys";
import { useBackupState } from "@/lib/recovery/state";
import { useIsMember } from "@/lib/v1c/hooks";

const ownerAbi = parseAbi([
  "function addOwnerAddress(address owner)",
  "function removeOwnerAtIndex(uint256 index, bytes owner)",
  "function isOwnerAddress(address account) view returns (bool)",
  "function nextOwnerIndex() view returns (uint256)",
  "function ownerAtIndex(uint256 index) view returns (bytes)",
]);

/** The batch that removes an address owner, or nothing if it is not one. */
export async function removeOwnerCalls(client: NonNullable<ReturnType<typeof usePublicClient>>, me: Address, key: Address): Promise<Call[]> {
  const code = await client.getCode({ address: me });
  if (!code || code === "0x") return [];
  const bytes = encodeAbiParameters([{ type: "address" }], [key]);
  const n = Number(await client.readContract({ address: me, abi: ownerAbi, functionName: "nextOwnerIndex" }));
  for (let i = 0; i < n; i++) {
    const o = await client.readContract({ address: me, abi: ownerAbi, functionName: "ownerAtIndex", args: [BigInt(i)] });
    if (o.toLowerCase() === bytes.toLowerCase())
      return [{ to: me, data: encodeFunctionData({ abi: ownerAbi, functionName: "removeOwnerAtIndex", args: [BigInt(i), bytes] }) }];
  }
  return [];
}

/** Add `key` as an owner (if it is not one yet) and record it, in one operation. */
export async function addBackupCalls(
  client: NonNullable<ReturnType<typeof usePublicClient>>,
  me: Address,
  module: Address,
  kind: 1 | 2,
  key: Address,
  proof: `0x${string}`,
): Promise<Call[]> {
  const code = await client.getCode({ address: me });
  const owner = !!code && code !== "0x" && (await client.readContract({ address: me, abi: ownerAbi, functionName: "isOwnerAddress", args: [key] }));
  const record: Call = { to: module, data: encodeFunctionData({ abi: recoveryModuleAbi, functionName: "setBackupKey", args: [kind, key, proof] }) };
  return owner ? [record] : [{ to: me, data: encodeFunctionData({ abi: ownerAbi, functionName: "addOwnerAddress", args: [key] }) }, record];
}

const pick3 = () => {
  const all = Array.from({ length: 12 }, (_, i) => i);
  const rnd = crypto.getRandomValues(new Uint32Array(3));
  return [0, 1, 2].map((i) => all.splice(rnd[i] % all.length, 1)[0]).sort((a, b) => a - b);
};

/**
 * Show the twelve words once, check three of them against the paper, then add
 * their key. Nothing goes to the chain before the check, and the words leave
 * this component's state only as an address and a signature.
 */
export function WordsSetup({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const state = useBackupState();
  const [words] = useState(newWords);
  const [asked] = useState(pick3);
  const [step, setStep] = useState<"show" | "check">("show");
  const [answers, setAnswers] = useState(["", "", ""]);
  const list = useMemo(() => words.split(" "), [words]);
  const right = asked.every((w, i) => tidyWords(answers[i]) === list[w]);
  const { busy, run, note } = useAction();

  const save = () =>
    run(async () => {
      const me = address!;
      const key = wordsAccount(words).address;
      const proof = await wordsProof(words, me, addresses.recoveryModule);
      // New words replace old ones: the old key stops being an owner.
      const old = state.data?.wordsKey;
      const drop = old ? await removeOwnerCalls(client!, me, old) : [];
      const add = await addBackupCalls(client!, me, addresses.recoveryModule, BACKUP_KIND.words, key, proof);
      await sendBatch([...drop, ...add]);
      await state.refetch();
      onDone();
    });

  return (
    <FullScreen testid="words-setup" labelledBy="words-title" onCancel={() => !busy && onCancel()}>
      <h1 id="words-title" className="font-heading text-2xl font-extrabold text-primary">
        {step === "show" ? t("wordsShowTitle") : t("wordsCheckTitle")}
      </h1>
      {step === "show" ? (
        <>
          <p className="rounded-lg border-2 border-danger bg-danger/10 p-lg text-sm font-semibold text-foreground">{t("wordsShowWarn")}</p>
          <p className="text-sm text-foreground">{t("wordsRisk")}</p>
          {/* English BIP-39 words, so always left to right. */}
          <ol dir="ltr" data-testid="words-list" className="grid grid-cols-2 gap-sm" translate="no">
            {list.map((w, i) => (
              <li key={i} className="rounded-md bg-surface-alt px-md py-sm font-mono text-base text-foreground">
                <span className="text-muted">{i + 1}. </span>
                <span data-word>{w}</span>
              </li>
            ))}
          </ol>
          <div className="mt-auto flex flex-col gap-sm">
            <button type="button" className={primary} onClick={() => setStep("check")}>{t("wordsWrote")}</button>
            <button type="button" className={outline} onClick={onCancel}>{t("later")}</button>
          </div>
        </>
      ) : (
        <>
          {asked.map((w, i) => (
            <label key={w} className="flex flex-col gap-xs text-sm font-medium text-foreground">
              {t("wordN", { n: w + 1 })}
              <input
                dir="ltr" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
                data-testid={`word-check-${w + 1}`}
                value={answers[i]}
                onChange={(e) => setAnswers((a) => a.map((v, j) => (j === i ? e.target.value : v)))}
                className={`${input} font-mono`}
              />
            </label>
          ))}
          {answers.every(Boolean) && !right && <p className="text-sm text-danger">{t("wordsWrong")}</p>}
          <p className="text-sm text-muted">{t("recoveryRemoves")}</p>
          {note}
          <div className="mt-auto flex flex-col gap-sm">
            <button type="button" className={primary} disabled={!right || busy} onClick={save}>{busy ? "…" : t("wordsSave")}</button>
            <button type="button" className={outline} disabled={busy} onClick={() => setStep("show")}>{t("wordsBack")}</button>
          </div>
        </>
      )}
    </FullScreen>
  );
}

/** May this account pay for the setup: a member, or one that pays its own gas (a desk). */
/** A member can once approved; a desk once its network-fee balance can pay
 *  (it holds no coin of its own, so before that the setup would be refused). */
function useCanSetUp(audience: "customer" | "desk") {
  const { isMember } = useIsMember();
  const { address } = useAccount();
  const { v1 } = useAddresses();
  const tank = useTank(audience === "desk" ? address : undefined).data;
  if (audience !== "desk") return isMember;
  return BigInt(v1.paymaster) === 0n || (!!tank && tank.level !== "empty");
}

export function WordsCard({ audience }: { audience: "customer" | "desk" }) {
  const t = useTranslations("recovery");
  const tTank = useTranslations("tank");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const state = useBackupState();
  const can = useCanSetUp(audience);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { busy, run, note } = useAction();
  const s = state.data;

  const remove = () =>
    run(async () => {
      const fresh = (await state.refetch()).data;
      if (!fresh?.wordsKey || fresh.atLimit) throw new Error("blocked");
      await sendBatch([
        ...(await removeOwnerCalls(client!, address!, fresh.wordsKey)),
        { to: addresses.recoveryModule, data: encodeFunctionData({ abi: recoveryModuleAbi, functionName: "setBackupKey", args: [BACKUP_KIND.words, "0x0000000000000000000000000000000000000000", "0x"] }) },
      ]);
      setConfirm(false);
      await state.refetch();
    });

  return (
    <Method id="words" title={t("wordsTitle")} state={s?.hasWords ? "on" : "off"} what={t("wordsWhat")} risk={t("wordsRisk")}>
      <p className="text-sm font-semibold text-foreground">{t("wordsRequired")}</p>
      {s && !s.hasWords && s.wordsKey && <p className="text-sm text-danger">{t("removedByRecovery")}</p>}
      {!can && <p className="text-sm text-muted">{audience === "desk" ? tTank("wordsNeedFuel") : t("needsSarraf")}</p>}
      {note}
      {s && (!s.hasWords ? (
        <button type="button" className={primary} disabled={!can || busy} onClick={() => setOpen(true)}>{t("wordsStart")}</button>
      ) : (
        <>
          <button type="button" className={outline} disabled={busy} onClick={() => setOpen(true)}>{t("wordsReplace")}</button>
          {s.atLimit ? (
            <p data-testid="words-remove-blocked" className="text-sm text-muted">{t("wordsRemoveBlocked")}</p>
          ) : !confirm ? (
            <button type="button" className={danger} onClick={() => setConfirm(true)}>{t("wordsRemove")}</button>
          ) : (
            <>
              <p className="text-sm text-foreground">{t("wordsRemoveConfirm")}</p>
              <button type="button" className={danger} disabled={busy} onClick={remove}>{busy ? "…" : t("wordsRemove")}</button>
              <button type="button" className={primary} disabled={busy} onClick={() => setConfirm(false)}>{t("cancel")}</button>
            </>
          )}
        </>
      ))}
      {open && <WordsSetup onDone={() => setOpen(false)} onCancel={() => setOpen(false)} />}
    </Method>
  );
}

const LATER = (a: string) => `dovizir.words.later.${a.toLowerCase()}`;
export const postponedWords = (a: string) => {
  try { return localStorage.getItem(LATER(a)) === "1"; } catch { return false; }
};

/**
 * The registration step: asked once, as soon as the account can do it, and it
 * can be postponed. `onSettled` lets the next onboarding question wait for it.
 */
export function WordsStep({ audience, onSettled }: { audience: "customer" | "desk"; onSettled?: () => void }) {
  const t = useTranslations("recovery");
  const { address } = useAccount();
  const state = useBackupState();
  const { enabled } = useIsMember();
  const can = useCanSetUp(audience);
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const ask = !!address && enabled && can && state.data?.hasWords === false && !postponedWords(address);
  if (ask && !open && !dismissed) setOpen(true);
  if (!open || !address) return null;
  const later = () => {
    try { localStorage.setItem(LATER(address), "1"); } catch { /* asked again next time */ }
    setOpen(false);
    setDismissed(true);
    onSettled?.();
  };
  return <WordsIntro onLater={later} onDone={() => { setOpen(false); setDismissed(true); onSettled?.(); }} title={t("bannerTitle")} />;
}

function WordsIntro({ title, onLater, onDone }: { title: string; onLater: () => void; onDone: () => void }) {
  const t = useTranslations("recovery");
  const [go, setGo] = useState(false);
  if (go) return <WordsSetup onDone={onDone} onCancel={onLater} />;
  return (
    <FullScreen testid="words-step" labelledBy="words-step-title">
      <h1 id="words-step-title" className="font-heading text-2xl font-extrabold text-primary">{title}</h1>
      <p className="text-sm text-foreground">{t("wordsWhat")}</p>
      <p className="text-sm font-semibold text-foreground">{t("wordsRequired")}</p>
      <p className="rounded-md border-s-4 border-danger bg-danger/10 p-md text-sm text-foreground"><b>{t("risk")} </b>{t("wordsRisk")}</p>
      <div className="mt-auto flex flex-col gap-sm">
        <button type="button" className={primary} onClick={() => setGo(true)}>{t("wordsStart")}</button>
        <button type="button" className={outline} data-safe onClick={onLater}>{t("later")}</button>
      </div>
    </FullScreen>
  );
}

/** Stays on every screen until the words are on. It cannot be dismissed. */
export function WordsBanner({ href }: { href: string }) {
  const t = useTranslations("recovery");
  const { pathname } = useLocation();
  const state = useBackupState();
  if (state.data?.hasWords !== false || pathname === href) return null;
  return (
    <Link to={`${href}#words`} data-testid="words-banner" className="block rounded-lg border-2 border-danger bg-danger/10 p-md">
      <span className="block text-sm font-bold text-danger">{t("bannerTitle")}</span>
      <span className="block text-sm text-foreground">{t("bannerBody")}</span>
      <span className="block text-sm font-semibold text-primary underline">{t("bannerCta")}</span>
    </Link>
  );
}
