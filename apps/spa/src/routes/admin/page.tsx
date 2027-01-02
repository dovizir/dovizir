"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, useConnect, useDisconnect, usePublicClient, useReadContract, useSignTypedData } from "wagmi";
import { formatEther, isAddress, parseUnits, type Hex } from "viem";
import { Card, Row, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { guardAbi, paymasterAbi, poolAbi, registryAbi } from "@/lib/v1d/abi";
import { fmt6, short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { indexer, indexerAdmin, logoUrl, saveSarrafProfile } from "@/lib/indexer";
import { fileToBase64 } from "@/lib/ramp";
import { hasCap, pendingFloorRise } from "@/lib/v1d/desk-math";
import { sha256Base64 } from "@/lib/ramp-auth";
import { buildSarrafProfileUpdateTypedData, getChain, getChainId, recoveryModuleAbi } from "@dovizir/sdk";
import { useSearchParams } from "react-router-dom";
import { OpsDashboard } from "./ops";
import { RecoveryReview } from "./recovery";
import { PledgeRegister } from "./pledges";
import { SarrafRequests } from "./sarraf-requests";
import { DONOR_PLEDGES } from "@/lib/support/flag";
import { SHOP_ESCROW } from "@/lib/shop/flag";
import { ShopAdminSection } from "@/components/shop/admin-section";
import { TreasuryFigures, useChargeRate, useFeeDate, useRedeemRate } from "@/components/desk/issuance-fee";
import { BusinessAdmin, NewSarrafGasAdmin, useBusinessApprover } from "@/components/admin-business";
import { HandleAdmin } from "@/components/admin-handle";
import { CostClaimsAdmin } from "@/components/desk/cost-claims";
import { MAX_FEE_BPS, MAX_REDEEM_BPS, bpsPercent } from "@/lib/v1d/issuance-fee";

/** The chain's gas coin (CELO in production). */
const COIN = getChain().nativeCurrency.symbol;

/** A cap of type(uint256).max means "no limit": say so, never print the number. */
function useCapText() {
  const t = useTranslations("v1d");
  return (cap: bigint) => (hasCap(cap) ? `${fmt6(cap)} USDT` : t("noLimit"));
}

function CapSetter({ label, fn, current }: { label: string; fn: "setDefaultWalletCap" | "setDefaultSarrafCap"; current?: bigint }) {
  const t = useTranslations("v1d");
  const a = useV1();
  const qc = useQueryClient();
  const tx = useTx();
  const capText = useCapText();
  const [v, setV] = useState("");
  let cap: bigint | null = null;
  try { cap = v ? parseUnits(v, 6) : null; } catch { /* invalid */ }
  return (
    <div className="py-sm">
      <Row label={label} value={current === undefined ? "…" : capText(current)} />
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

/** The certification minimum: lowering at once, raising with 30 and 60 days' notice. */
function FloorAdmin() {
  const t = useTranslations("cert");
  const tv = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const tx = useTx();
  const date = useFeeDate();
  const [v, setV] = useState("");
  const q = useQuery({
    queryKey: ["cert-floor"],
    enabled: !!pc,
    queryFn: async () => {
      const read = (functionName: "floor" | "certifiedFloor" | "scheduledFloor" | "MAX_FLOOR" | "MIN_ENTRY_TWAB" | "floorRaisedAt") =>
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName }) as Promise<bigint>;
      const [entry, held, scheduled, max, min, raisedAt, block] = await Promise.all([
        read("floor"), read("certifiedFloor"), read("scheduledFloor"), read("MAX_FLOOR"), read("MIN_ENTRY_TWAB"), read("floorRaisedAt"), pc!.getBlock(),
      ]);
      return { entry, held, max, min, pending: pendingFloorRise(scheduled, Number(raisedAt), true, Number(block.timestamp)) };
    },
  });
  if (!q.data) return <p className="text-sm text-muted">…</p>;
  const { entry, held, max, min, pending } = q.data;
  let next: bigint | null = null;
  try { next = v ? parseUnits(v, 6) : null; } catch { /* invalid */ }
  // While a rise is under way only the current minimum (or lower) is accepted.
  const ok = next !== null && next >= min && next <= max && (next <= held || !pending);
  return (
    <div data-testid="admin-floor">
      <Row label={t("adminNewcomers")} value={`${fmt6(entry)} USDT`} />
      <Row label={t("adminCertified")} value={`${fmt6(held)} USDT`} />
      {pending ? <p className="py-xs text-xs text-danger">{t("adminRise", { amount: `\u2068${fmt6(pending.floor)} USDT\u2069`, date: date(pending.at) })}</p> : null}
      <div className="mt-xs flex gap-sm">
        <input dir="ltr" inputMode="decimal" className={inputCls} placeholder={t("adminNew")} aria-label={t("adminNew")} value={v} onChange={(e) => setV(e.target.value)} />
        <button className={btnCls} disabled={!ok || tx.state.status === "pending"}
          onClick={async () => {
            await tx.send({ address: a.sarrafRegistry, abi: registryAbi, functionName: "setFloor", args: [next!] });
            void qc.invalidateQueries({ queryKey: ["cert-floor"] });
          }}>
          {tv("set")}
        </button>
      </div>
      <TxStatus state={tx.state} />
    </div>
  );
}

/** Suspend a sarraf (7 days' public notice, with a reason), or cancel / lift it. */
function SuspendAdmin() {
  const t = useTranslations("suspend");
  const a = useV1();
  const pc = usePublicClient();
  const qc = useQueryClient();
  const tx = useTx();
  const date = useFeeDate();
  const [who, setWho] = useState("");
  const [reason, setReason] = useState("");
  const ok = isAddress(who);
  const q = useQuery({
    queryKey: ["suspension", who],
    enabled: ok && !!pc,
    queryFn: async () => {
      const [from, block] = await Promise.all([
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "suspendedFrom", args: [who as Hex] }),
        pc!.getBlock(),
      ]);
      const stored = await indexer.sarraf(who).then((r) => r.suspension?.reason).catch(() => undefined);
      return { from: Number(from), now: Number(block.timestamp), reason: stored };
    },
  });
  const s = ok ? q.data : undefined;
  async function write(functionName: "suspend" | "unsuspend", args: readonly unknown[]) {
    await tx.send({ address: a.sarrafRegistry, abi: registryAbi, functionName, args });
    void qc.invalidateQueries({ queryKey: ["suspension"] });
  }
  return (
    <div className="flex flex-col gap-sm" data-testid="admin-suspend">
      <input dir="ltr" className={inputCls} placeholder="0x…" aria-label={t("adminWho")} data-testid="admin-suspend-who" value={who} onChange={(e) => setWho(e.target.value.trim())} />
      {s ? (
        <p className={`text-sm ${s.from ? "text-danger" : "text-muted"}`} data-testid="admin-suspend-state">
          {s.from ? t(s.now >= s.from ? "adminNow" : "adminAnnounced", { date: date(s.from) }) : t("adminNone")}
          {s.from && s.reason ? <span dir="auto" className="block text-muted">{s.reason}</span> : null}
        </p>
      ) : null}
      {s && !s.from ? (
        <>
          <input dir="auto" maxLength={200} className={inputCls} placeholder={t("adminReason")} aria-label={t("adminReason")} data-testid="admin-suspend-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <p className="text-xs text-muted">{t("adminPublic")}</p>
          <button className={btnCls} data-testid="admin-suspend-go" disabled={!reason.trim() || tx.state.status === "pending"} onClick={() => write("suspend", [who, reason.trim()])}>
            {t("adminAnnounce")}
          </button>
        </>
      ) : null}
      {s?.from ? (
        <button className={btn2Cls} data-testid="admin-unsuspend" disabled={tx.state.status === "pending"} onClick={() => write("unsuspend", [who])}>
          {t(s.now >= s.from ? "adminLift" : "adminCancel")}
        </button>
      ) : null}
      <TxStatus state={tx.state} />
    </div>
  );
}

/** A fee rate: raising it (30 days' notice) or lowering it (at once). */
function RateAdmin({ testid, useRate, queryKey, max, raise, lower }: {
  testid: string;
  useRate: () => ReturnType<typeof useChargeRate>;
  queryKey: string;
  max: bigint;
  raise: "raiseIssuanceFee" | "raiseRedeemFee";
  lower: "lowerIssuanceFee" | "lowerRedeemFee";
}) {
  const t = useTranslations("fee");
  const a = useV1();
  const tx = useTx();
  const date = useFeeDate();
  const qc = useQueryClient();
  const [v, setV] = useState("");
  const q = useRate();
  if (!q.data) return <p className="text-sm text-muted">{q.isError ? t("unreadable") : t("loading")}</p>;
  const { bps: rate, pending } = q.data;
  const next = /^\d{1,2}$/.test(v) ? BigInt(v) : null;
  const up = next !== null && next > rate;
  return (
    <div data-testid={testid}>
      <Row label={t("adminRate")} value={`${bpsPercent(rate)}% (${rate} bps)`} />
      {pending ? <p className="py-xs text-xs text-danger">{t("pending", { rate: `${bpsPercent(pending.bps)}%`, date: date(pending.at) })}</p> : null}
      <div className="mt-xs flex gap-sm">
        <input dir="ltr" inputMode="numeric" className={inputCls} placeholder={t("adminNewRate")} aria-label={t("adminNewRate")} value={v} onChange={(e) => setV(e.target.value)} />
        <button className={btnCls} disabled={next === null || next === rate || next > max || tx.state.status === "pending"}
          onClick={async () => {
            await tx.send({ address: a.protocolGuard, abi: guardAbi, functionName: up ? raise : lower, args: [next!] });
            void qc.invalidateQueries({ queryKey: [queryKey] });
          }}>
          {up ? t("adminRaise") : t("adminLower")}
        </button>
      </div>
      <p className="mt-xs text-xs text-muted">{t("adminRules", { ceiling: `\u2066${bpsPercent(max)}%\u2069` })}</p>
      <TxStatus state={tx.state} />
    </div>
  );
}

function Override() {
  const t = useTranslations("v1d");
  const a = useV1();
  const pc = usePublicClient();
  const tx = useTx();
  const capText = useCapText();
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
      {ok && cur.data !== undefined ? <p className="mt-xs text-xs text-muted">{t("currentCap")}: <bdi>{capText(cur.data)}</bdi></p> : null}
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
      const [cert, supply, twab] = await Promise.all([
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [addr] }),
        pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "backingOf", args: [addr] }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "twabOf", args: [addr] }),
      ]);
      const profile = await indexer.sarrafProfile(addr).then((r) => r.profile).catch(() => null);
      return { cert, supply, twab, profile };
    },
  });
  return (
    <>
      <input dir="ltr" className={inputCls} placeholder="0x…" value={who} onChange={(e) => setWho(e.target.value)} />
      {q.data ? (
        <div className="mt-sm">
          <Row label={t("profileName")} value={q.data.profile?.name ?? "—"} />
          <Row label={t("certStatus")} value={q.data.cert ? t("certified") : t("notCertified")} />
          <Row label={t("totalHawala")} value={`${fmt6(q.data.supply)} USDT`} />
          <Row label={t("twabNow")} value={`${fmt6(q.data.twab)} USDT`} />
        </div>
      ) : null}
    </>
  );
}

type Editing = { sarraf: string; name: string; logo?: string; listed: boolean };

/** Every sarraf the indexer knows, with live on-chain figures per row. */
function AllSarrafs({ onEdit }: { onEdit: (e: Editing) => void }) {
  const t = useTranslations("v1g3");
  const td = useTranslations("v1d");
  const tn = useTranslations("newSarraf");
  const a = useV1();
  const pc = usePublicClient();
  const q = useQuery({
    queryKey: ["v1d-admin", "all-sarrafs"],
    enabled: !!pc,
    refetchInterval: 30_000,
    retry: 0,
    queryFn: async ({ signal }) => {
      const { sarrafs, all } = await indexerAdmin.sarrafs(signal);
      const rows = await Promise.all(
        sarrafs.map(async (s) => {
          const addr = s.sarraf as Hex;
          const [cert, supply, cap] = await Promise.all([
            pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [addr] }),
            pc!.readContract({ address: a.reservePool, abi: poolAbi, functionName: "backingOf", args: [addr] }),
            pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "sarrafCapOf", args: [addr] }),
          ]);
          return { ...s, cert, supply, cap, fees: BigInt(s.feesGenerated) };
        }),
      );
      return { rows, all };
    },
  });
  if (q.isLoading) return <p className="text-sm text-muted">{t("loading")}</p>;
  if (q.isError) return <Msg tone="danger">{t("loadError")}</Msg>;
  const rows = q.data?.rows ?? [];
  const hidden = q.data && !q.data.all ? <p className="mt-xs text-xs text-muted">{tn("listHidden")}</p> : null;
  if (!rows.length) return <><p className="text-sm text-muted">{t("empty")}</p>{hidden}</>;
  const usdt = (v: bigint) => <span dir="ltr">{fmt6(v)}</span>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs" data-testid="all-sarrafs">
        <thead>
          <tr className="text-start text-muted">
            {["colName", "colCertified", "colSupply", "colCap", "colHeadroom", "colFees", "colListed", ""].map((k) => (
              <th key={k} className="px-xs py-xs text-start font-medium">{k ? t(k) : ""}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((r) => (
            <tr key={r.sarraf} className="text-foreground">
              <td className="px-xs py-xs">
                <div className="flex items-center gap-xs">
                  {logoUrl(r.profile?.logo) ? <img src={logoUrl(r.profile?.logo)} alt="" className="h-5 w-5 rounded-sm object-contain" /> : null}
                  <span dir="auto">{r.profile?.name ?? t("unnamed")}</span>
                </div>
                <span dir="ltr" className="font-mono text-muted">{short(r.sarraf)}</span>
              </td>
              <td className="px-xs py-xs">{r.cert ? t("yes") : t("no")}</td>
              <td className="px-xs py-xs">{usdt(r.supply)}</td>
              <td className="px-xs py-xs">{hasCap(r.cap) ? usdt(r.cap) : td("noLimit")}</td>
              <td className="px-xs py-xs">{hasCap(r.cap) ? usdt(r.cap > r.supply ? r.cap - r.supply : 0n) : td("noLimit")}</td>
              <td className="px-xs py-xs">{usdt(r.fees)}</td>
              <td className="px-xs py-xs">{r.profile ? (r.profile.listed ? t("yes") : t("no")) : "—"}</td>
              <td className="px-xs py-xs">
                <button type="button" className="min-w-[44px] text-primary underline"
                  onClick={() => onEdit({ sarraf: r.sarraf, name: r.profile?.name ?? "", logo: r.profile?.logo, listed: r.profile?.listed ?? true })}>
                  {t("edit")}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-xs text-xs text-muted">{t("unitNote")}</p>
      {hidden}
    </div>
  );
}

const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"];
const LOGO_MAX = 256 * 1024;

/** Maintainer-signed write of a sarraf's display name, logo and listing. */
function ProfileEditor({ initial }: { initial: Editing | null }) {
  const t = useTranslations("v1g3");
  const a = useV1();
  const qc = useQueryClient();
  const { signTypedDataAsync } = useSignTypedData();
  const [sarraf, setSarraf] = useState("");
  const [name, setName] = useState("");
  const [listed, setListed] = useState(true);
  const [mode, setMode] = useState<"keep" | "none" | "url" | "upload">("none");
  const [keep, setKeep] = useState<string | undefined>();
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [state, setState] = useState<{ s: "idle" | "busy" | "done" | "error"; msg?: string }>({ s: "idle" });

  useEffect(() => {
    if (!initial) return;
    setSarraf(initial.sarraf);
    setName(initial.name);
    setListed(initial.listed);
    setKeep(initial.logo);
    setMode(initial.logo ? "keep" : "none");
    setFile(null);
    setState({ s: "idle" });
  }, [initial]);

  const fileError = file && (!LOGO_TYPES.includes(file.type) || file.size > LOGO_MAX) ? t("logoRules") : null;
  const ok = isAddress(sarraf) && name.trim().length > 0 && name.trim().length <= 64 &&
    (mode !== "url" || /^https:\/\/\S+$/.test(url)) && (mode !== "upload" || (!!file && !fileError));

  async function save() {
    setState({ s: "busy" });
    try {
      let logo = "";
      let logoUpload: { mime: string; dataBase64: string } | undefined;
      if (mode === "url") logo = url.trim();
      if (mode === "keep" && keep) {
        const m = keep.match(/^\/sarraf-logos\/([0-9a-f]{64})\./);
        logo = m ? `sha256:${m[1]}` : keep;
      }
      if (mode === "upload" && file) {
        const dataBase64 = await fileToBase64(file);
        logo = `sha256:${(await sha256Base64(dataBase64)).slice(2)}`;
        logoUpload = { mime: file.type, dataBase64 };
      }
      const issuedAt = Math.floor(Date.now() / 1000);
      const update = { sarraf: sarraf as Hex, name: name.trim(), logo, listed, issuedAt: BigInt(issuedAt) };
      const signature = await signTypedDataAsync(buildSarrafProfileUpdateTypedData(update, getChainId(), a.protocolGuard) as never);
      await saveSarrafProfile({ update: { ...update, issuedAt }, signature, logoUpload });
      setState({ s: "done" });
      qc.invalidateQueries({ queryKey: ["v1d-admin"] });
    } catch (e) {
      const msg = (e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message;
      setState({ s: "error", msg: msg.slice(0, 240) });
    }
  }

  return (
    <div className="flex flex-col gap-sm">
      <label className="text-xs text-muted">{t("address")}
        <input dir="ltr" className={inputCls} placeholder="0x…" value={sarraf} onChange={(e) => setSarraf(e.target.value)} />
      </label>
      <label className="text-xs text-muted">{t("name")}
        <input dir="auto" maxLength={64} className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset className="text-xs text-foreground">
        <legend className="mb-xs text-muted">{t("logo")}</legend>
        <div className="flex flex-wrap gap-md">
          {keep ? <label className="flex items-center gap-xs"><input type="radio" checked={mode === "keep"} onChange={() => setMode("keep")} />{t("logoKeep")}</label> : null}
          <label className="flex items-center gap-xs"><input type="radio" checked={mode === "none"} onChange={() => setMode("none")} />{t("logoNone")}</label>
          <label className="flex items-center gap-xs"><input type="radio" checked={mode === "url"} onChange={() => setMode("url")} />{t("logoUrl")}</label>
          <label className="flex items-center gap-xs"><input type="radio" checked={mode === "upload"} onChange={() => setMode("upload")} />{t("logoUpload")}</label>
        </div>
        {mode === "url" ? <input dir="ltr" className={`${inputCls} mt-xs`} placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} /> : null}
        {mode === "upload" ? (
          <input type="file" accept={LOGO_TYPES.join(",")} className="mt-xs block text-xs" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        ) : null}
        <p className="mt-xs text-muted">{t("logoRules")}</p>
        {fileError ? <p className="text-danger">{fileError}</p> : null}
      </fieldset>
      <label className="flex items-center gap-xs text-xs text-foreground">
        <input type="checkbox" checked={listed} onChange={(e) => setListed(e.target.checked)} /> {t("listed")}
      </label>
      <p className="text-xs text-muted">{t("listedHint")}</p>
      <button className={btnCls} disabled={!ok || state.s === "busy"} onClick={save}>
        {state.s === "busy" ? t("saving") : t("save")}
      </button>
      {state.s === "done" ? <Msg tone="success">{t("saved")}</Msg> : null}
      {state.s === "error" ? <Msg tone="danger">{state.msg}</Msg> : null}
    </div>
  );
}

export default function AdminPage() {
  const t = useTranslations("v1d");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const pauseTx = useTx();
  const tg = useTranslations("v1g3");
  const tc = useTranslations("cert");
  const ts2 = useTranslations("suspend");
  const tf = useTranslations("fee");
  const tq = useTranslations("claims");
  const to = useTranslations("v1ops");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [params, setParams] = useSearchParams();
  const wanted = params.get("tab");
  const tab = wanted === "ops" || wanted === "recovery" || wanted === "requests" || (DONOR_PLEDGES && wanted === "pledges") || (SHOP_ESCROW && wanted === "shopping") ? wanted : "console";
  const tr = useTranslations("recovery");
  const ts = useTranslations("support");
  const ta = useTranslations("askSarraf");
  const tShop = useTranslations("shopping");
  // The dedicated recovery wallet may open the review queue, and nothing else.
  const signer = useReadContract({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "dovizirRecoverer" });
  const isSigner = !!address && signer.data?.toLowerCase() === address.toLowerCase();
  // So may the business approver its own console.
  const approver = useBusinessApprover();
  const isApprover = !!address && approver?.toLowerCase() === address.toLowerCase();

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
        pc!.readContract({ address: a.paymaster, abi: paymasterAbi, functionName: "maintainerFund" }),
        pc!.getBalance({ address: address! }),
      ]);
      return { maintainer, paused, until: Number(until), dw, ds, deposit, eth };
    },
  });
  const stats = useQuery({ queryKey: ["v1d-admin", "stats"], retry: 0, queryFn: ({ signal }) => indexer.stats(signal) });

  if (!address)
    return (
      <div className="flex flex-col gap-md">
        <Msg>{t("connectFirst")}</Msg>
        <BrowserWalletConnect />
      </div>
    );
  if (data.isLoading) return <p className="text-sm text-muted">{t("loading")}</p>;
  const d = data.data;
  if (isSigner && d && d.maintainer.toLowerCase() !== address.toLowerCase())
    return (
      <div className="flex flex-col gap-lg">
        <RecoveryReview />
        <BrowserWalletConnect />
      </div>
    );
  if (isApprover && d && d.maintainer.toLowerCase() !== address.toLowerCase())
    return (
      <div className="flex flex-col gap-lg">
        <BusinessAdmin />
        <BrowserWalletConnect />
      </div>
    );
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

  const tabs = (
    <div role="tablist" className="flex flex-wrap gap-xs border-b border-border">
      {(["console", "ops", "recovery", "requests", ...(DONOR_PLEDGES ? (["pledges"] as const) : []), ...(SHOP_ESCROW ? (["shopping"] as const) : [])] as const).map((k) => (
        <button key={k} type="button" role="tab" aria-selected={tab === k} data-testid={`admin-tab-${k}`}
          className={`-mb-px border-b-2 px-md py-sm text-sm font-medium ${tab === k ? "border-primary text-primary" : "border-transparent text-muted"}`}
          onClick={() => setParams(k === "console" ? {} : { tab: k }, { replace: true })}>
          {k === "shopping" ? tShop("nav") : k === "pledges" ? ts("adminTab") : k === "requests" ? ta("adminTab") : k === "recovery" ? tr("adminTab") : to(k === "ops" ? "tabOps" : "tabConsole")}
        </button>
      ))}
    </div>
  );

  if (tab === "recovery")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <RecoveryReview />
      </div>
    );

  if (tab === "requests")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <SarrafRequests />
      </div>
    );

  if (tab === "shopping")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <ShopAdminSection />
      </div>
    );
  if (tab === "pledges")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <PledgeRegister />
      </div>
    );

  if (tab === "ops")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <OpsDashboard />
      </div>
    );

  return (
    <div className="flex flex-col gap-xl">
      {tabs}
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

      <Card title={tc("adminTitle")} hint={tc("adminHint")}>
        <FloorAdmin />
      </Card>

      <Card title={ts2("adminTitle")} hint={ts2("adminHint")}>
        <SuspendAdmin />
      </Card>

      <BusinessAdmin maintainer />

      <NewSarrafGasAdmin />

      <HandleAdmin />

      <Card title={tf("title")} hint={tf("adminHint")}>
        <RateAdmin testid="admin-issuance-fee" useRate={useChargeRate} queryKey="charge-rate" max={MAX_FEE_BPS} raise="raiseIssuanceFee" lower="lowerIssuanceFee" />
      </Card>

      <Card title={tf("redeemTitle")} hint={tf("redeemHint")}>
        <RateAdmin testid="admin-redeem-fee" useRate={useRedeemRate} queryKey="redeem-rate" max={MAX_REDEEM_BPS} raise="raiseRedeemFee" lower="lowerRedeemFee" />
        <div className="mt-md border-t border-border pt-sm text-sm">
          <TreasuryFigures />
        </div>
      </Card>

      <Card title={tq("title")} hint={tq("adminHint")}>
        <CostClaimsAdmin />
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

      <Card title={tg("allTitle")} hint={tg("allHint")}>
        <AllSarrafs onEdit={(e) => { setEditing(e); document.getElementById("profile-editor")?.scrollIntoView({ behavior: "smooth" }); }} />
      </Card>

      <div id="profile-editor">
        <Card title={tg("profileTitle")} hint={tg("profileHint")}>
          <ProfileEditor initial={editing} />
        </Card>
      </div>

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
    <button type="button" className={btn2Cls} disabled={isPending} data-testid="admin-browser-wallet"
      onClick={() => { disconnect(); connect({ connector: injected }); }}>
      {t("connectBrowserWallet")}
    </button>
  );
}
