"use client";

import { useCallback, useEffect, useState } from "react";
import { useBackupState } from "@/lib/recovery/state";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { encodeAbiParameters, parseAbi } from "viem";
import { V1cScanner } from "@/components/v1c-scanner";
import { FullScreen } from "@/components/v1h-full-screen";
import { peekCredential } from "@/lib/embedded/passkey";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { smartWalletOwnerAbi } from "@/lib/v1c/abis";
import { parseDeviceKey, splitPublicKey } from "@/lib/v1c/device-key";
import { codeMatches, deviceCode } from "@/lib/v1h/confirm-code";
import { decodeOwner, isSameKey, removable, type Owner } from "@/lib/v1h/owners";

const card = "flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card";
const primary = "rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50";
const outline = "rounded-pill border border-primary py-sm text-sm font-medium text-primary disabled:opacity-50";
const danger = "rounded-pill border border-danger py-md text-sm font-bold text-danger disabled:opacity-50";

const viewAbi = parseAbi([
  "function nextOwnerIndex() view returns (uint256)",
  "function ownerAtIndex(uint256) view returns (bytes)",
]);

type Key = { x: `0x${string}`; y: `0x${string}` };

const thisDeviceKey = (): Key | null => {
  const c = peekCredential();
  return c ? splitPublicKey(c.publicKey) : null;
};

/** The account's owners, read from the chain. Not yet deployed: this device and recovery. */
function useOwners() {
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  return useQuery({
    queryKey: ["owners", address],
    enabled: !!address && !!client,
    refetchInterval: 30_000,
    queryFn: async (): Promise<Owner[]> => {
      const code = await client!.getCode({ address: address! });
      if (!code || code === "0x") {
        const k = thisDeviceKey();
        const own = k ? [encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [k.x, k.y])] : [];
        const all = [...own, encodeAbiParameters([{ type: "address" }], [addresses.recoveryModule])];
        return all.map((b, i) => decodeOwner(i, b)!);
      }
      const n = Number(await client!.readContract({ address: address!, abi: viewAbi, functionName: "nextOwnerIndex" }));
      const all = await Promise.all(
        Array.from({ length: n }, (_, i) => client!.readContract({ address: address!, abi: viewAbi, functionName: "ownerAtIndex", args: [BigInt(i)] })),
      );
      return all.map((b, i) => decodeOwner(i, b)).filter((o): o is Owner => o !== null);
    },
  });
}

/**
 * "Add a device" and "who can spend from this account". Adding is the most
 * dangerous thing in the app (the new key is a full owner), so: it starts only
 * from a tap here (the key is never read from a URL or a link), then a
 * full-screen warning, then the new device's own code typed by hand.
 */
export function V1hDevices({ onPasskeys, desk }: { onPasskeys?: (n: number) => void; desk?: boolean } = {}) {
  const tr = useTranslations("recovery");
  const backup = useBackupState().data;
  const t = useTranslations("v1h");
  const tc = useTranslations("v1c");
  const tCommon = useTranslations("common");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const owners = useOwners();

  const [started, setStarted] = useState(false);
  const [pasted, setPasted] = useState("");
  const [scanning, setScanning] = useState(false);
  const [warning, setWarning] = useState<Key | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [addState, setAddState] = useState<"idle" | "done" | "error">("idle");
  const [removing, setRemoving] = useState<Owner | null>(null);
  const [removeState, setRemoveState] = useState<"idle" | "done" | "error">("idle");

  const parsed = pasted ? parseDeviceKey(pasted) : null;
  const onScan = useCallback((text: string) => {
    setPasted(text);
    setScanning(false);
  }, []);

  function stop() {
    setStarted(false);
    setPasted("");
    setScanning(false);
    setWarning(null);
    setTyped("");
  }

  async function send(functionName: "addOwnerPublicKey" | "removeOwnerAtIndex", args: readonly unknown[]) {
    const hash = await writeContractAsync({ address: address!, abi: smartWalletOwnerAbi, functionName, args } as never);
    await client!.waitForTransactionReceipt({ hash });
    await owners.refetch();
  }

  async function add() {
    if (!warning || !address || !codeMatches(typed, deviceCode(warning))) return;
    setBusy(true);
    setAddState("idle");
    try {
      // Self-call on our own account: the paymaster allows exactly this.
      await send("addOwnerPublicKey", [warning.x, warning.y]);
      stop();
      setAddState("done");
    } catch {
      setWarning(null);
      setTyped("");
      setAddState("error");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    const o = removing;
    // Re-checked against a fresh read: the list may have changed under us.
    const fresh = (await owners.refetch()).data;
    if (!o || !fresh || !fresh.some((f) => f.index === o.index && f.bytes === o.bytes) || removable(o, fresh, thisDeviceKey(), addresses.recoveryModule) !== "ok") {
      setRemoving(null);
      setRemoveState("error");
      return;
    }
    setBusy(true);
    setRemoveState("idle");
    try {
      await send("removeOwnerAtIndex", [BigInt(o.index), o.bytes]);
      setRemoveState("done");
    } catch {
      setRemoveState("error");
    } finally {
      setRemoving(null);
      setBusy(false);
    }
  }

  const list = owners.data;
  const mine = thisDeviceKey();
  const passkeys = list?.filter((o) => o.kind === "passkey").length;
  useEffect(() => {
    if (passkeys !== undefined) onPasskeys?.(passkeys);
  }, [passkeys, onPasskeys]);
  /** A recorded recovery-words or hardware key: managed (and limited) in its own card. */
  const backupName = (o: Owner) => {
    if (o.kind !== "address") return null;
    const a = o.address.toLowerCase();
    if (a === backup?.wordsKey?.toLowerCase()) return tr("wordsTitle");
    // Only the desk has a hardware card. A customer must be able to remove such a
    // key here: it may have been planted by someone who once had access.
    if (desk && a === backup?.hardwareKey?.toLowerCase()) return tr("hardwareTitle");
    return null;
  };
  const name = (o: Owner) => {
    const own = backupName(o);
    if (own) return own;
    if (o.kind === "passkey") return isSameKey(o, mine) ? t("thisDevice") : t("otherDevice");
    return o.address.toLowerCase() === addresses.recoveryModule.toLowerCase() ? t("recoveryOwner") : t("unknownOwner");
  };

  return (
    <>
      {address && <section className={card} id="devices" data-testid="devices">
        <h2 className="text-base font-medium text-foreground">{t("devicesTitle")}</h2>
        <p className="text-sm text-muted">{t("devicesBody")}</p>
        {owners.isError && <p className="text-sm text-danger">{tc("requestFailed")}</p>}
        {removeState === "done" && <p className="rounded-md bg-success/10 p-md text-sm text-success">{t("removed")}</p>}
        {removeState === "error" && <p className="text-sm text-danger">{tc("requestFailed")}</p>}
        <ul className="flex flex-col divide-y divide-border">
          {list?.map((o) => {
            const can = backupName(o) ? "backup" : removable(o, list, mine, addresses.recoveryModule);
            return (
              <li key={o.index} className="flex flex-col gap-xs py-md" data-testid="owner" data-kind={o.kind} data-removable={can}>
                <p className={`text-sm font-semibold ${o.kind === "address" && can === "ok" ? "text-danger" : "text-foreground"}`}>{name(o)}</p>
                {can === "backup" && <p className="text-xs text-muted">{tr("manageInCard")}</p>}
                <p className="break-all text-xs text-muted">
                  {o.kind === "passkey" ? (
                    <>{t("deviceCode")} <span dir="ltr" className="font-mono">{deviceCode(o)}</span></>
                  ) : null}
                </p>
                {can === "recovery" && <p className="text-xs text-muted">{t("recoveryOwnerHint")}</p>}
                {can === "lastPasskey" && <p className="text-xs text-muted">{t("lastDevice")}</p>}
                {can === "thisDevice" && <p className="text-xs text-muted">{t("removeFromOther")}</p>}
                {can === "ok" && (
                  <button type="button" disabled={busy} onClick={() => setRemoving(o)} className="self-start rounded-pill border border-danger px-lg py-xs text-sm font-medium text-danger disabled:opacity-50">
                    {t("remove")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>}

      <section className={card}>
        <h2 className="text-base font-medium text-foreground">{tc("addDeviceTitle")}</h2>
        <p className="text-sm text-muted">{tc("addDeviceBody")}</p>
        {addState === "done" && <p role="status" className="rounded-md bg-success/10 p-md text-sm font-semibold text-success">{t("added")}</p>}
        {addState === "error" && <p className="text-sm text-danger">{tc("requestFailed")}</p>}
        {!started ? (
          <button type="button" className={outline} disabled={!address} onClick={() => { setStarted(true); setAddState("idle"); }}>
            {t("addStart")}
          </button>
        ) : (
          <>
            {scanning ? (
              <V1cScanner onResult={onScan} onClose={() => setScanning(false)} />
            ) : (
              <button type="button" onClick={() => setScanning(true)} className={outline}>{tc("scanQr")}</button>
            )}
            <textarea
              dir="ltr"
              rows={3}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder="dvzkey:…"
              className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-xs text-foreground outline-none focus:border-focus"
            />
            {pasted && !parsed && <p className="text-xs text-danger">{tc("badKey")}</p>}
            <button type="button" className={primary} disabled={!parsed} onClick={() => setWarning(parsed)}>{t("addContinue")}</button>
            <button type="button" className="min-h-[44px] text-sm font-medium text-primary" onClick={stop}>{tCommon("cancel")}</button>
          </>
        )}
      </section>

      {warning && (
        <FullScreen testid="add-device-warning" labelledBy="add-warning-title" onCancel={() => !busy && stop()}>
          <h1 id="add-warning-title" className="font-heading text-2xl font-extrabold text-danger">{t("warnTitle")}</h1>
          <p className="rounded-lg border-2 border-danger bg-danger/10 p-lg text-base font-bold text-foreground">{t("warnMoney")}</p>
          <p className="text-sm text-foreground">{t("warnScam")}</p>
          <p className="text-sm text-foreground">{t("warnOwn")}</p>
          <label htmlFor="add-code" className="text-sm font-medium text-foreground">{t("typeCode")}</label>
          <input
            id="add-code"
            dir="ltr"
            inputMode="numeric"
            autoComplete="off"
            maxLength={8}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-center font-mono text-2xl tracking-widest text-foreground outline-none focus:border-focus"
          />
          <div className="mt-auto flex flex-col gap-sm">
            <button type="button" data-safe disabled={busy} onClick={stop} className={primary}>{tCommon("cancel")}</button>
            <button type="button" disabled={busy || !codeMatches(typed, deviceCode(warning))} onClick={add} className={danger}>
              {busy ? "…" : t("warnConfirm")}
            </button>
          </div>
        </FullScreen>
      )}

      {removing && (
        <FullScreen testid="remove-device-confirm" labelledBy="remove-title" onCancel={() => !busy && setRemoving(null)}>
          <h1 id="remove-title" className="font-heading text-2xl font-extrabold text-danger">{t("removeTitle")}</h1>
          <p className="text-base text-foreground">{t("removeBody")}</p>
          <p className="text-sm font-semibold text-foreground">{name(removing)}</p>
          <div className="mt-auto flex flex-col gap-sm">
            <button type="button" data-safe disabled={busy} onClick={() => setRemoving(null)} className={primary}>{tCommon("cancel")}</button>
            <button type="button" disabled={busy} onClick={remove} className={danger}>{busy ? "…" : t("remove")}</button>
          </div>
        </FullScreen>
      )}
    </>
  );
}
