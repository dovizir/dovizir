"use client";

import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { zeroAddress, type Hex } from "viem";
import { Card, TxStatus, Msg, inputCls, btnCls } from "./v1d-ui";
import { iouAbi, memberAbi, poolAbi, registryAbi, trancheIdOf } from "@/lib/v1d/abi";
import { fmt6, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { sarrafLabel } from "@/lib/directory";
import { indexer } from "@/lib/indexer";

/**
 * Audit D-B: when a member's sarraf is decertified (by itself or, now, by
 * the maintainer via evaluateFor), the member's hawala is still fully backed and can
 * move 1:1, fee-free, to a certified sarraf that accepts migrations
 * (ReservePool.migrate also rehomes the membership). Shown only then.
 */
export function MigrateBanner() {
  const t = useTranslations("v1ef");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const tx = useTx();
  const [to, setTo] = useState<string>("");

  const q = useQuery({
    queryKey: ["v1ef-migrate", address],
    enabled: !!address && !!pc && a.memberRegistry !== zeroAddress,
    refetchInterval: 30_000,
    queryFn: async () => {
      const me = address!;
      const from = (await pc!.readContract({
        address: a.memberRegistry, abi: memberAbi, functionName: "sarrafOf", args: [me],
      })) as Hex;
      if (from === zeroAddress) return null;
      const [certified, balance] = await Promise.all([
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [from] }),
        pc!.readContract({ address: a.iouToken, abi: iouAbi, functionName: "balanceOf", args: [me, trancheIdOf(from)] }),
      ]);
      if (certified || balance === 0n) return null;
      // Candidates: certified per the indexer, accepting per the chain (the
      // accepting flag has no event, so it is always read live).
      const list = await indexer.certifiedSarrafs().catch(() => ({ sarrafs: [] }));
      const checks = await Promise.all(
        list.sarrafs
          .filter((s) => s.address.toLowerCase() !== from.toLowerCase())
          .map(async (s) => {
            const [c, acc] = await Promise.all([
              pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isCertified", args: [s.address as Hex] }),
              pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "isAccepting", args: [s.address as Hex] }),
            ]);
            return c && acc ? s : null;
          }),
      );
      return { from, balance, targets: checks.filter((x): x is NonNullable<typeof x> => x !== null) };
    },
  });

  const s = q.data;
  // Moving mints the same amount again, so it counts as receiving.
  const selfBlocked = useRecipientBlocked(address, q.data?.balance ? 1n : 0n);
  if (!s) return null;
  const target = to || s.targets[0]?.address || "";

  return (
    <Card title={t("movedTitle")} hint={t("movedHint")}>
      {s.targets.length === 0 ? (
        <Msg>{t("noneAccepting")}</Msg>
      ) : (
        <div className="flex flex-col gap-sm">
          <label className="text-xs text-muted" htmlFor="v1ef-target">{t("pickSarraf")}</label>
          <select id="v1ef-target" className={inputCls} value={target} onChange={(e) => setTo(e.target.value)}>
            {s.targets.map((x) => (
              <option key={x.address} value={x.address}>
                {sarrafLabel(x.address, x.name)}
              </option>
            ))}
          </select>
          {selfBlocked && <RecipientBlockedNote self />}
          <div>
            <button
              className={btnCls}
              disabled={!target || selfBlocked || tx.state.status === "pending"}
              onClick={async () => {
                await tx.send({ address: a.reservePool, abi: poolAbi, functionName: "migrate", args: [s.from, target as Hex, s.balance] });
                qc.invalidateQueries();
              }}
            >
              {t("move", { amount: fmt6(s.balance) })}
            </button>
            <TxStatus state={tx.state} />
          </div>
        </div>
      )}
    </Card>
  );
}
