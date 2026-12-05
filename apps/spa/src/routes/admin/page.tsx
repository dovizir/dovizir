"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, useConnect, useDisconnect, usePublicClient } from "wagmi";
import { formatEther, isAddress, parseUnits, type Hex } from "viem";
import { Card, Row, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { guardAbi, paymasterAbi, poolAbi, registryAbi } from "@/lib/v1d/abi";
import { fmt6, short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { indexer } from "@/lib/indexer";
import { getChain } from "@dovizir/sdk";

/** The chain's gas coin (CELO in production). */
const COIN = getChain().nativeCurrency.symbol;

function CapSetter({ label, fn, current }: { label: string; fn: "setDefaultWalletCap" | "setDefaultSarrafCap"; current?: bigint }) {
  const t = useTranslations("v1d");
  const a = useV1();
  const qc = useQueryClient();
  const tx = useTx();
  const [v, setV] = useState("");
  let cap: bigint | null = null;
  try { cap = v ? parseUnits(v, 6) : null; } catch { /* invalid */ }
  return (
    <div className="py-sm">
      <Row label={label} value={current === undefined ? "…" : `${fmt6(current)} USDT`} />
      <div className="mt-xs flex gap-sm">
        <input dir="ltr" inputMode="decimal" className={inputCls} placeholder={t("newCap")} value={v} onChange={(e) => setV(e.target.value)} />
        <button className={btnCls} disabled={cap === null || tx.state.status === "pending"}
          onClick={async () => { await tx.send({ address: a.protocolGuard, abi: guardAbi, functionName: fn, args: [cap!] }); qc.invalidateQueries({ queryKey: ["v1d-admin"] }); }}>
          {t("set")}
        </button>
      </div>
      <TxStatus state={tx.state} />
    </div>
  );
}

function Override() {
  const t = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const tx = useTx();
  const [kind, setKind] = useState<"wallet" | "sarraf">("wallet");
  const [who, setWho] = useState("");
  const [v, setV] = useState("");
  const ok = isAddress(who);
  let cap: bigint | null = null;
  try { cap = v !== "" ? parseUnits(v, 6) : null; } catch { /* invalid */ }
  const cur = useQuery({
    queryKey: ["v1d-admin", "cap", kind, who, tx.state.status],
    enabled: ok,
    queryFn: () => pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: kind === "wallet" ? "walletCapOf" : "sarrafCapOf", args: [who as Hex] }),
  });
  return (
    <div className="py-sm">
      <div className="flex gap-sm">
        <select className={`${inputCls} max-w-[9rem]`} value={kind} onChange={(e) => setKind(e.target.value as "wallet" | "sarraf")}>
          <option value="wallet">{t("capWallet")}</option>
          <option value="sarraf">{t("capSarraf")}</option>
        </select>
        <input dir="ltr" className={inputCls} placeholder="0x…" value={who} onChange={(e) => setWho(e.target.value)} />
      </div>
      {ok && cur.data !== undefined ? <p className="mt-xs text-xs text-muted">{t("currentCap")}: <span dir="ltr">{fmt6(cur.data)} USDT</span></p> : null}
      <div className="mt-xs flex gap-sm">
        <input dir="ltr" inputMode="decimal" className={inputCls} placeholder={t("overrideCap")} value={v} onChange={(e) => setV(e.target.value)} />
        <button className={btnCls} disabled={!ok || cap === null || tx.state.status === "pending"}
          onClick={() => tx.send({ address: a.protocolGuard, abi: guardAbi, functionName: kind === "wallet" ? "setWalletCap" : "setSarrafCap", args: [who as Hex, cap!] })}>
          {t("set")}
        </button>
      </div>
      <p className="mt-xs text-xs text-muted">{t("overrideZero")}</p>
      <TxStatus state={tx.state} />
    </div>
  );
}

function SarrafLookup() {
  const t = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const [who, setWho] = useState("");
  const ok = isAddress(who);
  const q = useQuery({
    queryKey: ["v1d-admin", "sarraf", who],
    enabled: ok,
    queryFn: async () => {
      const addr = who as Hex;
      const [cert, backing, out, twab] = await Promise.all([
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [addr] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "backingOf", args: [addr] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "outstandingOf", args: [addr] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "twabOf", args: [addr] }),
      ]);
      const profile = await indexer.sarrafProfile(addr).then((r) => r.profile).catch(() => null);
      return { cert, backing, out, twab, profile };
    },
  });
  return (
    <>
      <input dir="ltr" className={inputCls} placeholder="0x…" value={who} onChange={(e) => setWho(e.target.value)} />
      {q.data ? (
        <div className="mt-sm">
          <Row label={t("profileName")} value={q.data.profile?.name ?? "—"} />
          <Row label={t("certStatus")} value={q.data.cert ? t("certified") : t("notCertified")} />
          <Row label={t("backing")} value={`${fmt6(q.data.backing)} USDT`} />
          <Row label={t("outstanding")} value={`${fmt6(q.data.out)} USDT`} />
          <Row label={t("twabNow")} value={`${fmt6(q.data.twab)} USDT`} />
        </div>
      ) : null}
    </>
  );
}

export default function AdminPage() {
  const t = useTranslations("v1d");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const pauseTx = useTx();

  const data = useQuery({
    queryKey: ["v1d-admin", address],
    enabled: !!address && !!pc,
    refetchInterval: 15_000,
    queryFn: async () => {
      const [maintainer, paused, until, dw, ds, deposit, eth] = await Promise.all([
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "maintainer" }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "paused" }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "pausedUntil" }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "defaultWalletCap" }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "defaultSarrafCap" }),
        pc!.readContract({ address: a.paymaster, abi: paymasterAbi, functionName: "getDeposit" }),
        pc!.getBalance({ address: address! }),
      ]);
      return { maintainer, paused, until: Number(until), dw, ds, deposit, eth };
    },
  });
  const stats = useQuery({ queryKey: ["v1d-admin", "stats"], retry: 0, queryFn: ({ signal }) => indexer.stats(signal) });

  if (!address) return <Msg>{t("connectFirst")}</Msg>;
  if (data.isLoading) return <p className="text-sm text-muted">{t("loading")}</p>;
  const d = data.data;
  if (!d || d.maintainer.toLowerCase() !== address.toLowerCase())
    return (
      <div className="flex flex-col gap-md">
        <Msg tone="danger">{t("notAuthorised")}</Msg>
        <BrowserWalletConnect />
      </div>
    );

  const now = Math.floor(Date.now() / 1000);
  const cooldownEnds = d.until ? d.until + 7 * 86400 : 0;
  const canPause = !d.paused && now >= cooldownEnds;

  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("dashboard")}>
        <Row label={t("paymasterDeposit")} value={`${Number(formatEther(d.deposit)).toFixed(5)} ${COIN}`} />
        <Row label={t("yourEth", { coin: COIN })} value={`${Number(formatEther(d.eth)).toFixed(5)} ${COIN}`} />
        <Row label={t("certifiedSarrafs")} value={stats.data ? stats.data.sarrafCount : "—"} />
        <Row label={t("protocolState")} value={d.paused ? t("paused") : t("running")} />
        {d.until ? <Row label={t("pausedUntil")} value={new Date(d.until * 1000).toLocaleString()} /> : null}
        <p className="mt-sm text-xs text-muted">{t("adminGasNote", { coin: COIN })}</p>
      </Card>

      <Card title={t("capsTitle")} hint={t("capsHint")}>
        <CapSetter label={t("defaultWalletCap")} fn="setDefaultWalletCap" current={d.dw} />
        <CapSetter label={t("defaultSarrafCap")} fn="setDefaultSarrafCap" current={d.ds} />
        <h3 className="mt-md text-sm font-medium text-foreground">{t("overrides")}</h3>
        <Override />
      </Card>

      <Card title={t("pauseTitle")} hint={t("pauseRules")}>
        <div className="flex gap-sm">
          <button className={btnCls} disabled={!canPause || pauseTx.state.status === "pending"}
            onClick={async () => { await pauseTx.send({ address: a.protocolGuard, abi: guardAbi, functionName: "pause" }); qc.invalidateQueries({ queryKey: ["v1d-admin"] }); }}>
            {t("pause")}
          </button>
          <button className={btn2Cls} disabled={!d.paused || pauseTx.state.status === "pending"}
            onClick={async () => { await pauseTx.send({ address: a.protocolGuard, abi: guardAbi, functionName: "unpause" }); qc.invalidateQueries({ queryKey: ["v1d-admin"] }); }}>
            {t("unpause")}
          </button>
        </div>
        {!d.paused && !canPause ? <p className="mt-xs text-xs text-muted">{t("cooldownUntil")}: <span dir="ltr">{new Date(cooldownEnds * 1000).toLocaleString()}</span></p> : null}
        <TxStatus state={pauseTx.state} />
      </Card>

      <Card title={t("profilesTitle")} hint={t("profilesHint")}>
        <SarrafLookup />
        <p className="mt-sm text-xs text-muted" dir="ltr">{short(address)}</p>
      </Card>
    </div>
  );
}

/** The maintainer is a hardware wallet (via a browser wallet such as Rabby or
 *  MetaMask + Ledger), not a phone passkey: offer the injected connector here. */
function BrowserWalletConnect() {
  const t = useTranslations("v1d");
  const { connectors, connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const injected = connectors.find((c) => c.type === "injected");
  if (!injected) return null;
  return (
    <button type="button" className={btn2Cls} disabled={isPending}
      onClick={() => { disconnect(); connect({ connector: injected }); }}>
      {t("connectBrowserWallet")}
    </button>
  );
}
