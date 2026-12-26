"use client";

/**
 * Getting into an EXISTING account from this phone: a key made here, then added
 * by another device or the sarraf, by the twelve words, by Dovizir (phone and
 * email) or by a hardware wallet.
 */
import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { encodeAbiParameters, encodeFunctionData, isAddress, parseAbi, type Address } from "viem";
import { toCoinbaseSmartAccount, type SmartAccount } from "viem/account-abstraction";
import { QrCode } from "@/components/notes/qr-code";
import { V1cScanner } from "@/components/v1c-scanner";
import { HelpLink } from "@/components/help/help-link";
import { card, input, outline, primary, useAction } from "./ui";
import { CodeFields, ContactFields } from "./dovizir";
import { linkExistingAccount } from "@/lib/embedded/passkey";
import { sendFromAccount, type Call } from "@/lib/embedded/send";
import { createPendingDeviceKey, encodeDeviceKey, peekPendingDeviceKey } from "@/lib/v1c/device-key";
import { deviceCode, reviewCode } from "@/lib/v1h/confirm-code";
import { recoveryApi } from "@/lib/recovery/api";
import { connectHardware, hardwareClient, injectedWallet, tidyWords, validWords, wordsAccount } from "@/lib/recovery/keys";
import { normalizeEmail, normalizePhone } from "@dovizir/sdk";

const acctAbi = parseAbi([
  "function addOwnerPublicKey(bytes32 x, bytes32 y)",
  "function removeOwnerAtIndex(uint256 index, bytes owner)",
  "function isOwnerAddress(address account) view returns (bool)",
  "function nextOwnerIndex() view returns (uint256)",
  "function ownerAtIndex(uint256 index) view returns (bytes)",
]);
const TICKET = "dovizir.recovery.ticket";

const pendingKey = async () => peekPendingDeviceKey() ?? (await createPendingDeviceKey());

async function finish(account: Address) {
  await linkExistingAccount(account);
  localStorage.removeItem(TICKET);
  window.location.assign("/");
}

/** Which of the accounts that recorded this key still have it as an owner. */
function useFindAccounts() {
  const client = usePublicClient();
  return useCallback(
    async (key: Address, kind: 1 | 2): Promise<Address[]> => {
      const { accounts } = await recoveryApi.byKey(key);
      const out: Address[] = [];
      for (const a of accounts.filter((x) => x.kind === kind))
        if (await client!.readContract({ address: a.account, abi: acctAbi, functionName: "isOwnerAddress", args: [key] })) out.push(a.account);
      return out;
    },
    [client],
  );
}

function NewKey() {
  const t = useTranslations("v1c");
  const th = useTranslations("v1h");
  const [newKey, setNewKey] = useState(peekPendingDeviceKey);
  const [linkAddr, setLinkAddr] = useState("");
  const [scanning, setScanning] = useState(false);
  const [notYet, setNotYet] = useState(false);
  const { busy, run, note } = useAction();
  const onScan = useCallback((text: string) => {
    setLinkAddr(text.trim());
    setScanning(false);
  }, []);
  const link = () =>
    run(async () => {
      setNotYet(false);
      try {
        await finish(linkAddr.trim() as Address);
      } catch (e) {
        if ((e as Error).message !== "not-an-owner-yet") throw e;
        setNotYet(true);
      }
    });
  return (
    <section className={card} data-testid="new-phone">
      <div className="flex items-center justify-between gap-md">
        <h2 className="text-base font-bold text-foreground">{t("newPhoneTitle")}</h2>
        <HelpLink audience="customer" article="lostPhone" />
      </div>
      <p className="text-sm text-muted">{t("newPhoneBody")}</p>
      <p className="text-sm text-muted">{t("lostBody")}</p>
      {note}
      {!newKey ? (
        <button type="button" className={primary} disabled={busy} onClick={() => run(async () => setNewKey(await createPendingDeviceKey()))}>
          {busy ? "…" : t("createKey")}
        </button>
      ) : (
        <div className="flex flex-col items-center gap-md">
          <QrCode value={encodeDeviceKey(newKey)} size={220} />
          <p className="text-sm text-foreground">{th("newPhoneCode")}</p>
          <p dir="ltr" data-testid="device-code" className="font-mono text-3xl font-bold tracking-widest text-foreground">{deviceCode(newKey)}</p>
          <p className="break-all text-xs text-muted" dir="ltr">{encodeDeviceKey(newKey)}</p>
          <div className="flex w-full flex-col gap-sm border-t border-border pt-md">
            <p className="text-sm text-muted">{t("linkBody")}</p>
            <input dir="ltr" data-testid="link-address" value={linkAddr} onChange={(e) => setLinkAddr(e.target.value)} className={`${input} text-xs`} />
            {scanning ? (
              <V1cScanner onResult={onScan} onClose={() => setScanning(false)} />
            ) : (
              <button type="button" onClick={() => setScanning(true)} className={outline}>{t("scanQr")}</button>
            )}
            {notYet && <p className="text-sm text-danger">{t("linkNotYet")}</p>}
            <button type="button" className={primary} disabled={!isAddress(linkAddr.trim()) || busy} onClick={link}>
              {busy ? "…" : t("linkButton")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function WithWords() {
  const t = useTranslations("recovery");
  const client = usePublicClient();
  const find = useFindAccounts();
  const [raw, setRaw] = useState("");
  const [accounts, setAccounts] = useState<Address[] | null>(null);
  const [manual, setManual] = useState("");
  const [removeOld, setRemoveOld] = useState(true);
  const { busy, run, note } = useAction();
  const words = tidyWords(raw);
  const valid = validWords(words);
  const account = accounts?.[0] ?? (isAddress(manual.trim()) ? (manual.trim() as Address) : null);

  const look = () => run(async () => setAccounts(await find(wordsAccount(words).address, 1).catch(() => [])));
  const take = (target: Address) =>
    run(async () => {
      const owner = wordsAccount(words);
      const mine = encodeAbiParameters([{ type: "address" }], [owner.address]);
      const n = Number(await client!.readContract({ address: target, abi: acctAbi, functionName: "nextOwnerIndex" }));
      const owners = await Promise.all(
        Array.from({ length: n }, (_, i) => client!.readContract({ address: target, abi: acctAbi, functionName: "ownerAtIndex", args: [BigInt(i)] })),
      );
      const ownerIndex = owners.findIndex((o) => o.toLowerCase() === mine.toLowerCase());
      if (ownerIndex < 0) throw new Error("not an owner");
      const key = await pendingKey();
      const signer = await toCoinbaseSmartAccount({ client: client!, owners: [owner], address: target, ownerIndex, version: "1.1" });
      const calls: Call[] = [{ to: target, data: encodeFunctionData({ abi: acctAbi, functionName: "addOwnerPublicKey", args: [key.x, key.y] }) }];
      // Passkeys only: the words and any hardware wallet stay.
      if (removeOld)
        owners.forEach((o, i) => {
          if (o.length === 130 && o.toLowerCase() !== `0x${key.x.slice(2)}${key.y.slice(2)}`.toLowerCase())
            calls.push({ to: target, data: encodeFunctionData({ abi: acctAbi, functionName: "removeOwnerAtIndex", args: [BigInt(i), o] }) });
        });
      await sendFromAccount(signer as unknown as SmartAccount, calls);
      setRaw("");
      await finish(target);
    });

  return (
    <section className={card} id="lost-words">
      <h2 className="text-base font-bold text-foreground">{t("lostWordsTitle")}</h2>
      <p className="rounded-md bg-danger/10 p-md text-sm font-semibold text-foreground">{t("lostWarn")}</p>
      <label className="flex flex-col gap-xs text-sm font-medium text-foreground">
        {t("lostWordsLabel")}
        <textarea
          dir="ltr" rows={3} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} translate="no"
          data-testid="lost-words-input" value={raw}
          onChange={(e) => { setRaw(e.target.value); setAccounts(null); }}
          className={`${input} font-mono`}
        />
      </label>
      {words.split(" ").length >= 12 && !valid && <p className="text-sm text-danger">{t("lostBadWords")}</p>}
      {note}
      {accounts === null ? (
        <button type="button" className={primary} disabled={!valid || busy} onClick={look}>{busy ? "…" : t("lostFind")}</button>
      ) : (
        <>
          {accounts.length === 0 && (
            <label className="flex flex-col gap-xs text-sm text-foreground">
              {t("lostNotFound")}
              <input dir="ltr" value={manual} onChange={(e) => setManual(e.target.value)} className={`${input} text-xs`} />
            </label>
          )}
          <label className="flex items-start gap-md text-sm text-foreground">
            <input type="checkbox" checked={removeOld} onChange={(e) => setRemoveOld(e.target.checked)} className="mt-1 size-5 shrink-0" />
            {t("lostRemoveOld")}
          </label>
          <button type="button" className={primary} data-testid="lost-words-take" disabled={!account || !valid || busy} onClick={() => take(account!)}>
            {busy ? "…" : t("lostTake")}
          </button>
        </>
      )}
    </section>
  );
}

function WithDovizir() {
  const t = useTranslations("recovery");
  const locale = useLocale();
  const config = useQuery({ queryKey: ["recovery-config"], queryFn: recoveryApi.config, retry: 0 });
  const [ticket, setTicket] = useState(() => localStorage.getItem(TICKET));
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [codes, setCodes] = useState<[string, string]>(["", ""]);
  const { busy, run, note } = useAction();
  const p = normalizePhone(phone);
  const m = normalizeEmail(email);
  const status = useQuery({
    queryKey: ["recovery-status", ticket],
    enabled: !!ticket,
    refetchInterval: 10_000,
    queryFn: () => recoveryApi.status(ticket!),
  });
  const s = status.data;
  const key = peekPendingDeviceKey();
  useEffect(() => {
    if (s?.state === "gone") { localStorage.removeItem(TICKET); setTicket(null); }
  }, [s?.state]);

  if (!ticket && config.data && !config.data.available) return null;
  const send = () =>
    run(async () => setChallenge((await recoveryApi.start({ phone: p, email: m })).challenge));
  const request = () =>
    run(async () => {
      const k = await pendingKey();
      const r = await recoveryApi.request({ challenge, phone: p, email: m, phoneCode: codes[0], emailCode: codes[1], x: k.x, y: k.y });
      localStorage.setItem(TICKET, r.ticket);
      setTicket(r.ticket);
    });
  const reset = () => { localStorage.removeItem(TICKET); setTicket(null); setChallenge(null); setCodes(["", ""]); };

  return (
    <section className={card} id="lost-dovizir">
      <h2 className="text-base font-bold text-foreground">{t("lostDovizirTitle")}</h2>
      {note}
      {ticket ? (
        <>
          <p role="status" data-testid="request-state" data-state={s?.state} className="rounded-md bg-surface-alt p-md text-sm font-semibold text-foreground">
            {s?.state === "started" ? t("stateStarted", { when: new Date((s.readyAt ?? 0) * 1000).toLocaleString(locale) })
              : s?.state === "done" ? t("stateDone")
              : s?.state === "rejected" ? t("stateRejected")
              : s?.state === "cancelled" ? t("stateCancelled")
              : t("stateReview")}
          </p>
          {key && s?.state !== "done" && (
            <p className="text-sm text-foreground">{t("newPhoneCode")} <span dir="ltr" data-testid="review-code" className="block font-mono text-xl font-bold">{reviewCode(key)}</span></p>
          )}
          {s?.state === "done" && s.account && (
            <button type="button" className={primary} disabled={busy} onClick={() => run(() => finish(s.account!))}>{busy ? "…" : t("lostTake")}</button>
          )}
          {(s?.state === "rejected" || s?.state === "cancelled") && <button type="button" className={outline} onClick={reset}>{t("again")}</button>}
        </>
      ) : !challenge ? (
        <>
          <ContactFields phone={phone} email={email} onPhone={setPhone} onEmail={setEmail} />
          <button type="button" className={primary} disabled={!p || !m || busy} onClick={send}>{busy ? "…" : t("sendCodes")}</button>
        </>
      ) : (
        <>
          <p className="text-sm text-muted">{t("codesMaybe")}</p>
          <CodeFields codes={codes} onChange={setCodes} />
          <button type="button" className={primary} disabled={codes.some((c) => c.length !== 6) || busy} onClick={request}>{busy ? "…" : t("lostRequest")}</button>
          <button type="button" className={outline} onClick={reset}>{t("again")}</button>
        </>
      )}
    </section>
  );
}

function WithHardware() {
  const t = useTranslations("recovery");
  const client = usePublicClient();
  const find = useFindAccounts();
  const [hw, setHw] = useState<Address | null>(null);
  const [accounts, setAccounts] = useState<Address[]>([]);
  const [manual, setManual] = useState("");
  const { busy, run, note } = useAction();
  const account = accounts[0] ?? (isAddress(manual.trim()) ? (manual.trim() as Address) : null);

  const connect = () =>
    run(async () => {
      const address = await connectHardware();
      setHw(address);
      setAccounts(await find(address, 2).catch(() => []));
    });
  // The hardware wallet calls the account itself; it pays this gas in CELO.
  const take = () =>
    run(async () => {
      const key = await pendingKey();
      const wallet = hardwareClient(hw!);
      await wallet.switchChain({ id: wallet.chain.id }).catch(() => {});
      const hash = await wallet.writeContract({ address: account!, abi: acctAbi, functionName: "addOwnerPublicKey", args: [key.x, key.y] });
      const receipt = await client!.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error("reverted");
      await finish(account!);
    });

  return (
    <section className={card} id="lost-hardware">
      <h2 className="text-base font-bold text-foreground">{t("lostHardwareTitle")}</h2>
      <p className="text-sm text-muted">{t("lostHardwareHint")}</p>
      {note}
      {!injectedWallet() ? (
        <p className="text-sm text-muted">{t("hardwareNoWallet")}</p>
      ) : !hw ? (
        <button type="button" className={outline} disabled={busy} onClick={connect}>{t("hardwareConnect")}</button>
      ) : (
        <>
          <p dir="ltr" className="break-all font-mono text-xs text-foreground">{hw}</p>
          {accounts.length === 0 && (
            <label className="flex flex-col gap-xs text-sm text-foreground">
              {t("lostNotFound")}
              <input dir="ltr" value={manual} onChange={(e) => setManual(e.target.value)} className={`${input} text-xs`} />
            </label>
          )}
          <button type="button" className={primary} data-testid="lost-hardware-take" disabled={!account || busy} onClick={take}>
            {busy ? "…" : t("lostHardwareGo")}
          </button>
        </>
      )}
    </section>
  );
}

export function LostPhone({ audience }: { audience: "customer" | "desk" }) {
  return (
    <>
      <NewKey />
      <WithWords />
      <WithDovizir />
      {audience === "desk" && <WithHardware />}
    </>
  );
}
