"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { zeroAddress, type Hex } from "viem";
import { Card, TxStatus, Msg, inputCls, btnCls } from "./v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { iouAbi, memberAbi, poolAbi, registryAbi, trancheIdOf } from "@/lib/v1d/abi";
import { fmt6, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { sarrafSlug } from "@dovizir/sdk";
import { sarrafLabel } from "@/lib/directory";
import { indexer } from "@/lib/indexer";
import { getJoinedSarraf, setJoinedSarraf } from "@/lib/embedded/account";

/**
 * Moving to another sarraf is always there and always free (ReservePool.migrate:
 * 1:1, from any sarraf to a live one that accepts). It ends the old membership
 * and starts none: the device's chosen sarraf becomes the target, so the
 * "awaiting approval" screen sends it the join request. Quiet while all is well; opened, with the reason, when the member's own
 * sarraf is suspended (or about to be) or no longer certified. A new sarraf has
 * lost nothing: its members read that it is new before they joined.
 */
export function MigrateBanner() {
  const t = useTranslations("v1ef");
  const ts = useTranslations("suspend");
  const date = useFeeDate();
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const { knownSarrafs } = useAddresses();
  const qc = useQueryClient();
  const tx = useTx();
  const [to, setTo] = useState<string>("");
  const [from, setFrom] = useState<string>("");

  const q = useQuery({
    queryKey: ["v1ef-migrate", address],
    enabled: !!address && !!pc && a.memberRegistry !== zeroAddress,
    refetchInterval: 30_000,
    queryFn: async () => {
      const me = address!;
      const own = (await pc!.readContract({
        address: a.memberRegistry, abi: memberAbi, functionName: "sarrafOf", args: [me],
      })) as Hex;
      const list = await indexer.certifiedSarrafs().catch(() => ({ sarrafs: [] }));
      const names = new Map(list.sarrafs.map((s) => [s.address.toLowerCase(), s.name]));
      const read = (functionName: "isCertified" | "isLive" | "isAccepting" | "suspendedFrom", sarraf: Hex) =>
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName, args: [sarraf] });
      // Every tranche held: the member's own first.
      const candidates = [...new Set([own, ...knownSarrafs, ...list.sarrafs.map((s) => s.address as Hex)].map((s) => s.toLowerCase() as Hex))]
        .filter((s) => s !== zeroAddress && s !== me.toLowerCase());
      const held = (
        await Promise.all(
          candidates.map(async (sarraf) => ({
            sarraf,
            balance: (await pc!.readContract({ address: a.iouToken, abi: iouAbi, functionName: "balanceOf", args: [me, trancheIdOf(sarraf)] })) as bigint,
          })),
        )
      ).filter((x) => x.balance > 0n);
      // The accepting flag has no event, so who can receive is read live.
      const targets = (
        await Promise.all(
          list.sarrafs.map(async (s) => {
            const [live, accepting] = await Promise.all([read("isLive", s.address as Hex), read("isAccepting", s.address as Hex)]);
            return live && accepting ? s : null;
          }),
        )
      ).filter((x): x is NonNullable<typeof x> => x !== null);
      let notice: { suspendedAt: number; now: number; certified: boolean; reason?: string } | null = null;
      if (own !== zeroAddress) {
        const [certified, suspendedFrom, block] = await Promise.all([read("isCertified", own), read("suspendedFrom", own), pc!.getBlock()]);
        const suspendedAt = Number(suspendedFrom);
        if (suspendedAt || !certified) {
          const info = await indexer.sarraf(own).catch(() => undefined);
          if (suspendedAt || info?.everCertified !== false)
            notice = { suspendedAt, now: Number(block.timestamp), certified: certified as boolean, reason: suspendedAt ? info?.suspension?.reason : undefined };
        }
      }
      return { own, held, targets, names, notice };
    },
  });

  const s = q.data;
  if (!s || (!s.notice && s.held.length === 0)) return null;
  // Option values are the sarraf's short code: a member never sees an address.
  const source = s.held.find((x) => sarrafSlug(x.sarraf) === from) ?? s.held[0];
  const targets = source ? s.targets.filter((x) => x.address.toLowerCase() !== source.sarraf) : [];
  const target = targets.find((x) => sarrafSlug(x.address) === to)?.address ?? targets[0]?.address ?? "";

  const form = !source ? null : targets.length === 0 ? (
    <Msg>{t("noneAccepting")}</Msg>
  ) : (
    <div className="flex flex-col gap-sm">
      {s.held.length > 1 ? (
        <label className="text-xs text-muted">
          {t("pickFrom")}
          <select className={inputCls} data-testid="move-from" value={sarrafSlug(source.sarraf)} onChange={(e) => setFrom(e.target.value)}>
            {s.held.map((x) => (
              <option key={x.sarraf} value={sarrafSlug(x.sarraf)}>
                {sarrafLabel(x.sarraf, s.names.get(x.sarraf))} · {fmt6(x.balance)} USDT
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label className="text-xs text-muted">
        {t("pickSarraf")}
        <select className={inputCls} data-testid="move-to" value={target ? sarrafSlug(target) : ""} onChange={(e) => setTo(e.target.value)}>
          {targets.map((x) => (
            <option key={x.address} value={sarrafSlug(x.address)}>
              {sarrafLabel(x.address, x.name)}
            </option>
          ))}
        </select>
      </label>
      <div>
        <button
          className={btnCls}
          data-testid="move-go"
          disabled={!target || tx.state.status === "pending"}
          onClick={async () => {
            // Leaving one's own sarraf: the new one is who to ask for approval.
            // Recorded before sending (the app may be closed while it confirms).
            const chosen = getJoinedSarraf();
            const leaving = s.own === zeroAddress || s.own.toLowerCase() === source.sarraf;
            if (leaving) setJoinedSarraf(target as Hex);
            const done = await tx.send({ address: a.reservePool, abi: poolAbi, functionName: "migrate", args: [source.sarraf, target as Hex, source.balance] });
            if (!done && leaving && chosen) setJoinedSarraf(chosen);
            qc.invalidateQueries();
          }}
        >
          {t("move", { amount: fmt6(source.balance) })}
        </button>
        <TxStatus state={tx.state} />
      </div>
    </div>
  );

  const notice = s.notice;
  if (!notice)
    return (
      <details className="rounded-md bg-surface p-lg shadow-sm" data-testid="move-sarraf">
        <summary className="cursor-pointer text-sm font-medium text-foreground">{t("moveTitle")}</summary>
        <p className="my-sm text-xs text-muted">{t("moveHint")}</p>
        {form}
      </details>
    );
  const inForce = notice.suspendedAt !== 0 && notice.now >= notice.suspendedAt;
  return (
    <div data-testid="move-sarraf">
      <Card
        title={notice.suspendedAt ? ts(inForce ? "memberNowTitle" : "memberSoonTitle") : t("movedTitle")}
        hint={notice.suspendedAt ? ts(inForce ? "memberNow" : "memberSoon", { date: date(notice.suspendedAt) }) : t("movedHint")}
      >
        {notice.suspendedAt ? <p className="mb-sm text-xs text-muted">{ts("memberRecovery")}</p> : null}
        {notice.reason ? <p className="mb-sm text-sm text-foreground">{ts("reason")}: <bdi dir="auto">{notice.reason}</bdi></p> : null}
        {form}
      </Card>
    </div>
  );
}
