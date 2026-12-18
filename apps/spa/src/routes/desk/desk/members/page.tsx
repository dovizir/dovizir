"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { ScanButton } from "@/components/v1d-scan";
import { kycAbi, memberAbi } from "@/lib/v1d/abi";
import { INDEXER_URL } from "@/lib/indexer";
import { useShopMark } from "@/lib/ramp-auth";
import { parseAccount, short, useDeskQueue, useTx, useV1 } from "@/lib/v1d/use-v1d";

type Req = { account: Hex; name: string; createdAt: number };

function RequestRow({ r, onDone, dismiss }: { r: Req; onDone: () => void; dismiss: (a: string) => Promise<unknown> }) {
  const t = useTranslations("v1d");
  const a = useV1();
  const tx = useTx();
  const markShop = useShopMark();
  const [idChecked, setIdChecked] = useState(false);
  const [shop, setShop] = useState(() => localStorage.getItem(`v1d-shop-${r.account}`) === "1");

  async function approve() {
    const h = await tx.send({ address: a.memberRegistry, abi: memberAbi, functionName: "addMember", args: [r.account] });
    if (!h) return;
    if (shop) localStorage.setItem(`v1d-shop-${r.account}`, "1");
    if (idChecked) await tx.send({ address: a.kycRegistry, abi: kycAbi, functionName: "attest", args: [r.account, 1] });
    if (shop) await markShop(r.account).catch(() => undefined); // server copy: survives a browser change
    await dismiss(r.account).catch(() => undefined);
    onDone();
  }

  return (
    <li className="py-md">
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <div>
          <p className="text-sm font-medium text-foreground" dir="auto">{r.name}</p>
          <p className="text-xs text-muted">
            <span dir="ltr" className="font-mono">{short(r.account)}</span> · {new Date(r.createdAt * (r.createdAt < 1e12 ? 1000 : 1)).toLocaleString()}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-md text-xs text-foreground">
          <label className="flex items-center gap-xs">
            <input type="checkbox" checked={idChecked} onChange={(e) => setIdChecked(e.target.checked)} /> {t("idChecked")}
          </label>
          <label className="flex items-center gap-xs">
            <input type="checkbox" checked={shop} onChange={(e) => setShop(e.target.checked)} /> {t("shopTag")}
          </label>
          <button className={btnCls} disabled={tx.state.status === "pending"} onClick={approve}>{t("approve")}</button>
          <button className={btn2Cls} disabled={tx.state.status === "pending"} onClick={() => dismiss(r.account).then(onDone)}>{t("dismiss")}</button>
        </div>
      </div>
      <TxStatus state={tx.state} />
    </li>
  );
}

export default function MembersPage() {
  const t = useTranslations("v1d");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const queue = useDeskQueue();
  const [loaded, setLoaded] = useState(false);
  const [paste, setPaste] = useState("");
  const manual = useTx();

  const list = useQuery({
    queryKey: ["v1d-queue", address],
    enabled: loaded && !!address,
    refetchInterval: 20_000,
    retry: 0,
    queryFn: async () => {
      const reqs = await queue.call();
      const flags = await Promise.all(
        reqs.map((r) => pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "isMember", args: [r.account] })),
      );
      return reqs.filter((_, i) => !flags[i]);
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["v1d-queue"] });

  const memberCount = useQuery({
    queryKey: ["v1d-count", address],
    enabled: !!address,
    retry: 0,
    queryFn: async () => {
      const r = await fetch(`${INDEXER_URL}/sarraf/${address}`);
      return ((await r.json()) as { memberCount: number }).memberCount;
    },
  });

  const account = parseAccount(paste);

  if (!address) return <Msg>{t("connectFirst")}</Msg>;

  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("membersTitle")} hint={t("membersHint")}>
        {memberCount.data !== undefined ? <p className="mb-md text-xs text-muted">{t("memberCount")}: <span dir="ltr">{memberCount.data}</span></p> : null}
        {!loaded ? (
          <button className={btnCls} onClick={() => setLoaded(true)}>{t("showRequests")}</button>
        ) : list.isLoading ? (
          <p className="text-sm text-muted">{t("loading")}</p>
        ) : list.isError ? (
          <Msg tone="danger">{t("queueError")}</Msg>
        ) : list.data && list.data.length === 0 ? (
          <p className="text-sm text-muted">{t("noRequests")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {list.data?.map((r) => (
              <RequestRow key={r.account} r={r} onDone={refresh} dismiss={(x) => queue.call(x)} />
            ))}
          </ul>
        )}
      </Card>

      <Card title={t("scanTitle")} hint={t("scanHint")}>
        <div className="flex flex-wrap items-start gap-sm">
          <input dir="ltr" className={`${inputCls} flex-1`} placeholder="0x…" value={paste} onChange={(e) => setPaste(e.target.value)} />
          <ScanButton onText={setPaste} />
          <button
            className={btnCls}
            disabled={!account || manual.state.status === "pending"}
            onClick={() => account && manual.send({ address: a.memberRegistry, abi: memberAbi, functionName: "addMember", args: [account] }).then(refresh)}
          >
            {t("approve")}
          </button>
        </div>
        {paste && !account ? <p className="mt-sm text-xs text-danger">{t("badAddress")}</p> : null}
        <TxStatus state={manual.state} />
      </Card>
    </div>
  );
}
