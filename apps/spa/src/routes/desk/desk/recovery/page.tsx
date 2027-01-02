"use client";

import { useEffect, useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { isHex, type Hex } from "viem";
import { Card, TxStatus, Msg, Row, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { ScanButton } from "@/components/v1d-scan";
import { memberAbi, recoveryAbi } from "@/lib/v1d/abi";
import { short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { parseDeviceKey } from "@/lib/v1c/device-key";
import { QrCode } from "@/components/notes/qr-code";

const b32 = (v: unknown): Hex | null => (typeof v === "string" && isHex(v) && v.length === 66 ? v : null);

function parseKey(raw: string): { x: Hex; y: Hex } | null {
  try {
    const j = JSON.parse(raw);
    const x = b32(j.x), y = b32(j.y);
    return x && y ? { x, y } : null;
  } catch {
    // The customer's phone shows "dvzkey:<x>:<y>" (lib/v1c/device-key) —
    // accept that and the other plain shapes too.
    return parseDeviceKey(raw);
  }
}

function fmtLeft(s: number) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}

export default function RecoveryPage() {
  const t = useTranslations("v1d");
  const tu = useTranslations("v1ui");
  const locale = useLocale();
  const tg = useTranslations("v1g2");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const tx = useTx();
  const [acctRaw, setAcctRaw] = useState("");
  const [keyRaw, setKeyRaw] = useState("");
  const [x, setX] = useState("");
  const [y, setY] = useState("");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    const i = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(i);
  }, []);

  // Someone who lost their phone knows their @handle, not their address.
  const target = useAccountInput(acctRaw);
  const account = target.address;
  const key = parseKey(keyRaw) ?? (b32(x) && b32(y) ? { x: x as Hex, y: y as Hex } : null);

  const info = useQuery({
    queryKey: ["v1d-recovery", account, address],
    enabled: !!account && !!address,
    refetchInterval: 15_000,
    queryFn: async () => {
      const [recoverer, sarraf, req, block] = await Promise.all([
        pc!.readContract({ address: a.recoveryModule, abi: recoveryAbi, functionName: "recovererOf", args: [account!] }),
        pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "sarrafOf", args: [account!] }),
        pc!.readContract({ address: a.recoveryModule, abi: recoveryAbi, functionName: "requestOf", args: [account!] }),
        pc!.getBlock(),
      ]);
      // The 72 h wait is measured in CHAIN time; keep the offset to this device's clock.
      const skew = Number(block.timestamp) - Math.floor(Date.now() / 1000);
      return { recoverer, sarraf, req, skew };
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["v1d-recovery"] });
  const d = info.data;
  const me = address?.toLowerCase();
  const notMine = d && d.sarraf.toLowerCase() !== me;
  const notChosen = d && !notMine && d.recoverer.toLowerCase() !== me;
  const pending = d && d.req.readyAt !== 0n;
  const readyAt = d ? Number(d.req.readyAt) : 0;
  const chainNow = now + (d?.skew ?? 0);
  const ready = pending && chainNow >= readyAt;
  const mine = pending && d!.req.initiatedBy.toLowerCase() === me;

  async function complete() {
    if (!account) return;
    for (let i = 0; i < 40; i++) {
      const sim = await pc!.simulateContract({ address: a.recoveryModule, abi: recoveryAbi, functionName: "execute", args: [account], account: address });
      const h = await tx.send({ address: a.recoveryModule, abi: recoveryAbi, functionName: "execute", args: [account] });
      if (!h) return;
      setProgress(i + 1);
      if (sim.result) break;
      const req = await pc!.readContract({ address: a.recoveryModule, abi: recoveryAbi, functionName: "requestOf", args: [account] });
      if (req.readyAt === 0n) break;
    }
    refresh();
  }

  if (!address) return <Msg>{t("connectFirst")}</Msg>;

  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("recoveryTitle")} hint={t("recoveryExplain")} help={<HelpLink audience="desk" article="recovery" />}>
        <div className="flex flex-col gap-sm">
          <label className="text-xs text-muted">{t("customerAccount")}</label>
          <div className="flex flex-wrap gap-sm">
            <input dir="ltr" className={`${inputCls} flex-1`} placeholder={tu("handleOrAddress")} aria-label={t("customerAccount")} value={acctRaw} onChange={(e) => setAcctRaw(e.target.value)} />
            <ScanButton onText={setAcctRaw} />
          </div>
          {target.state === "invalid" ? <p className="text-xs text-danger">{t("badAddress")}</p> : null}
          {target.state === "notFound" ? <p className="text-xs text-danger">{tg("handleNotFound")}</p> : null}
          {target.state === "notYours" ? <p className="text-xs text-danger">{t("notYourMember")}</p> : null}
          {account && target.handle ? (
            <p className="text-xs text-muted" data-testid="recovery-resolved">{tg("resolvesTo")}: <span dir="ltr" className="font-mono">{short(account)}</span></p>
          ) : null}
          {account ? (
            // The member never sees addresses elsewhere: the new phone scans this.
            <details className="text-xs text-muted" data-testid="recovery-account-code">
              <summary className="cursor-pointer">{t("accountCode")}</summary>
              <div className="mt-sm flex flex-col items-center gap-sm">
                <QrCode value={account} size={176} />
                <span dir="ltr" className="break-all font-mono">{account}</span>
              </div>
            </details>
          ) : null}
          <label className="mt-sm text-xs text-muted">{t("newKeyJson")}</label>
          <div className="flex flex-wrap gap-sm">
            <textarea dir="ltr" rows={2} className={`${inputCls} flex-1 font-mono`} placeholder='dvzkey:…' value={keyRaw} onChange={(e) => setKeyRaw(e.target.value)} />
            <ScanButton onText={setKeyRaw} />
          </div>
          <p className="text-xs text-muted">{t("orTwoFields")}</p>
          <div className="grid grid-cols-2 gap-sm">
            <input dir="ltr" className={`${inputCls} font-mono`} placeholder="x 0x…" value={x} onChange={(e) => setX(e.target.value)} />
            <input dir="ltr" className={`${inputCls} font-mono`} placeholder="y 0x…" value={y} onChange={(e) => setY(e.target.value)} />
          </div>
          {keyRaw || x || y ? (key ? null : <p className="text-xs text-danger">{t("badKey")}</p>) : null}
        </div>

        {notMine ? <div className="mt-md"><Msg tone="danger">{t("notYourMember")}</Msg></div> : null}
        {notChosen ? <div className="mt-md"><Msg tone="danger">{t("notChosen")}</Msg></div> : null}

        <div className="mt-md">
          <button
            className={btnCls}
            disabled={!account || !key || !d || !!notMine || !!notChosen || tx.state.status === "pending"}
            onClick={async () => {
              await tx.send({ address: a.recoveryModule, abi: recoveryAbi, functionName: "initiate", args: [account!, key!.x, key!.y] });
              refresh();
            }}
          >
            {t("startRecovery")}
          </button>
        </div>
      </Card>

      {pending ? (
        <Card title={t("pendingTitle")}>
          <Row label={t("customerAccount")} value={short(account!)} />
          <Row label={t("readyAt")} value={new Date(readyAt * 1000).toLocaleString(locale)} />
          <Row label={t("timeLeft")} value={ready ? t("ready") : fmtLeft(readyAt - chainNow)} />
          <Row label={t("startedBy")} value={mine ? t("you") : short(d!.req.initiatedBy)} />
          <div className="mt-md flex gap-sm">
            {!d!.req.started ? (
              <button className={btn2Cls} disabled={!mine || tx.state.status === "pending"} onClick={async () => { await tx.send({ address: a.recoveryModule, abi: recoveryAbi, functionName: "cancel", args: [account!] }); refresh(); }}>
                {t("withdraw")}
              </button>
            ) : null}
            <button className={btnCls} disabled={!ready || tx.state.status === "pending"} onClick={complete}>
              {t("complete")}
            </button>
          </div>
          {progress > 0 ? <p className="mt-sm text-xs text-muted">{t("steps")}: <span dir="ltr">{progress}</span></p> : null}
        </Card>
      ) : null}
      <TxStatus state={tx.state} />
    </div>
  );
}
