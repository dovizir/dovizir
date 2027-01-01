"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient, useSignTypedData } from "wagmi";
import { isAddress, type Hex } from "viem";
import { Card, Row, Msg, inputCls, btnCls } from "@/components/v1d-ui";
import { guardAbi, poolAbi, registryAbi } from "@/lib/v1d/abi";
import { fmt6, short, useV1 } from "@/lib/v1d/use-v1d";
import { indexer, indexerAdmin, logoUrl, saveSarrafProfile } from "@/lib/indexer";
import { fileToBase64 } from "@/lib/ramp";
import { hasCap } from "@/lib/v1d/desk-math";
import { sha256Base64 } from "@/lib/ramp-auth";
import { buildSarrafProfileUpdateTypedData, getChainId } from "@dovizir/sdk";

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
  const tc = useTranslations("maintainer.controls");
  const a = useV1();
  const pc = usePublicClient();
  const q = useQuery({
    queryKey: ["v1d-admin", "all-sarrafs"],
    enabled: !!pc,
    refetchInterval: 30_000,
    retry: 0,
    queryFn: async ({ signal }) => {
      const { sarrafs, all, small = 0 } = await indexerAdmin.sarrafs(signal);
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
      return { rows, all, small };
    },
  });
  if (q.isLoading) return <p className="text-sm text-muted">{t("loading")}</p>;
  if (q.isError) return <Msg tone="danger">{t("loadError")}</Msg>;
  const rows = q.data?.rows ?? [];
  const hidden = q.data && !q.data.all ? <p className="mt-xs text-xs text-muted">{tn("listHidden")}</p>
    : q.data?.small ? <p className="mt-xs text-xs text-muted" data-testid="small-sarrafs">{tc("smallSarrafs", { count: q.data.small })}</p> : null;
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

/** Every sarraf with its figures, its public name and logo, and one sarraf's state. */
export function SarrafCards() {
  const t = useTranslations("v1d");
  const tg = useTranslations("v1g3");
  const [editing, setEditing] = useState<Editing | null>(null);
  const editor = useRef<HTMLDivElement>(null);
  return (
    <>
      <Card title={tg("allTitle")} hint={tg("allHint")}>
        <AllSarrafs onEdit={(e) => { setEditing(e); editor.current?.scrollIntoView({ behavior: "smooth" }); }} />
      </Card>
      <div ref={editor}>
        <Card title={tg("profileTitle")} hint={tg("profileHint")}>
          <ProfileEditor initial={editing} />
        </Card>
      </div>
      <Card title={t("profilesTitle")} hint={t("profilesHint")}>
        <SarrafLookup />
      </Card>
    </>
  );
}
