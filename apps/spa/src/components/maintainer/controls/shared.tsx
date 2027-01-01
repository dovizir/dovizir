"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, useConnect, useDisconnect, usePublicClient, useReadContracts } from "wagmi";
import { getChain, recoveryModuleAbi } from "@dovizir/sdk";
import type { Hex } from "viem";
import { Msg, btn2Cls } from "@/components/v1d-ui";
import { costTreasuryAbi, guardAbi, registryAbi } from "@/lib/v1d/abi";
import { indexer } from "@/lib/indexer";
import { formatNative, groupUsdt, hasCap } from "@/lib/v1d/desk-math";
import { short, useV1 } from "@/lib/v1d/use-v1d";
import { sameAddress } from "./rules";

export const COIN = getChain().nativeCurrency.symbol;
/** Left-to-right islands: an amount with its unit, an address. */
export const ltr = (s: string) => `\u2066${s}\u2069`;
export const usdt = (v: bigint) => ltr(`${groupUsdt(v)} USDT`);
export const coins = (v: bigint) => ltr(`${formatNative(v)} ${COIN}`);
export const addr = (a: string) => ltr(short(a));

/** Who is connected. Each of the four keys sees only what it can sign. */
export function useRole() {
  const a = useV1();
  const { address } = useAccount();
  const q = useReadContracts({
    allowFailure: true,
    contracts: [
      { address: a.protocolGuard, abi: guardAbi, functionName: "maintainer" },
      { address: a.sarrafRegistry, abi: registryAbi, functionName: "businessApprover" },
      { address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "dovizirRecoverer" },
      { address: a.costTreasury, abi: costTreasuryAbi, functionName: "governor" },
    ],
  });
  const [m, b, r, g] = (q.data ?? []).map((x) => x.result as Hex | undefined);
  return {
    address,
    loading: q.isLoading,
    isMaintainer: sameAddress(address, m),
    isApprover: sameAddress(address, b),
    isRecoverer: sameAddress(address, r),
    /** Of the charity list: the maintainer, until the list is handed over. */
    isGovernor: sameAddress(address, g),
  };
}

/** The chain's own clock: every notice and wait is measured with it. */
export function useChainNow() {
  const pc = usePublicClient();
  return async () => Number((await pc!.getBlock({ blockTag: "latest" })).timestamp);
}

/** Date and time in the reader's calendar, as one direction island. */
export function useWhen() {
  const locale = useLocale();
  return (ts: number) => `\u2068${new Date(ts * 1000).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}\u2069`;
}

/**
 * Several isolated parts in the page's own order. In the RTL languages every
 * argument of a message is wrapped in a first-strong isolate (i18n/bidi.ts),
 * which skips isolated parts and so would put this phrase left to right.
 */
const inPageOrder = (s: string) => (document.documentElement.dir === "rtl" ? `\u200F${s}` : s);

/** "Name (0x12…34)", or the short address alone when no name is known. */
export async function whoIs(address: string): Promise<string> {
  const name = await indexer.sarrafProfile(address).then((r) => r.profile?.name).catch(() => undefined);
  return name ? inPageOrder(`\u2068${name}\u2069 (${addr(address)})`) : addr(address);
}

/** Names as a list of the reader's language: "A, B and C". */
export function useNames() {
  const locale = useLocale();
  return (names: string[]) => inPageOrder(new Intl.ListFormat(locale, { type: "conjunction" }).format(names.map((n) => `\u2068${n}\u2069`)));
}

/** A cap of type(uint256).max means "no limit": say so, never print the number. */
export function useCapText() {
  const t = useTranslations("v1d");
  return (cap: bigint) => (hasCap(cap) ? usdt(cap) : t("noLimit"));
}

/** One subject of a tab. Closed ones are not mounted, so they read nothing. */
export function Group({ id, title, open: initially = false, children }: { id?: string; title: string; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(initially);
  return (
    <section id={id} className="flex min-w-0 flex-col gap-md">
      <h2>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex min-h-[48px] w-full items-center justify-between gap-md rounded-md border border-border px-lg text-start text-base font-semibold text-foreground">
          {title}
          <span aria-hidden className={`text-muted transition-transform ${open ? "rotate-180" : ""}`}>▾</span>
        </button>
      </h2>
      {open ? children : null}
    </section>
  );
}

/** An address shown whole: the one thing a person can compare with their records. */
export function Address({ label, value, none }: { label: string; value: string; none?: string }) {
  return (
    <div className="text-sm">
      <p className="text-muted">{label}</p>
      {/^0x0{40}$/.test(value) ? <p className="font-medium text-foreground">{none ?? "—"}</p> : <p dir="ltr" className="break-all text-start font-mono text-[11px] font-medium text-foreground rtl:text-end">{value}</p>}
    </div>
  );
}

/** The maintainer is a hardware wallet (via a browser wallet such as Rabby or
 *  MetaMask + Ledger), not a phone passkey: offer the injected connector here. */
export function BrowserWalletConnect() {
  const t = useTranslations("v1d");
  const { connectors, connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const injected = connectors.find((c) => c.type === "injected");
  if (!injected) return null;
  return (
    <button type="button" className={btn2Cls} disabled={isPending} data-testid="admin-browser-wallet"
      onClick={() => { disconnect(); connect({ connector: injected }); }}>
      {t("connectBrowserWallet")}
    </button>
  );
}

/** Instead of a tab, for a wallet that holds none of its keys. */
export function NotYours() {
  const t = useTranslations("maintainer.controls");
  return (
    <div className="flex flex-col items-start gap-md" data-testid="not-yours">
      <Msg>{t("notYours")}</Msg>
      <BrowserWalletConnect />
    </div>
  );
}
