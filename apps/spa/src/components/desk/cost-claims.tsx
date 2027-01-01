"use client";

import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { parseAbi, type Hex } from "viem";
import { Card, Msg, TxStatus, btn2Cls } from "@/components/v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { useTx, useV1 } from "@/lib/v1d/use-v1d";
import { costTreasuryAbi } from "@/lib/v1d/abi";
import { groupUsdt as num } from "@/lib/v1d/desk-math";
import { LONG_STANDING, MIN_STANDING, VOTING_DAYS, claimStatus, noShare, safeLink } from "@/lib/v1d/claims";

const backingAbi = parseAbi([
  "function firstCertifiedAt(address) view returns (uint64)",
  "function twabAt(address sarraf, uint256 time) view returns (uint256)",
  "function wasStanding(address sarraf, uint256 at, uint256 since) view returns (bool)",
]);
/** The newest claims shown; older ones stay readable on chain. */
const SHOWN = 8;

const iso = (s: string) => `⁦${s}⁩`;
const usdt = (v: bigint) => iso(`${num(v)} USDT`);

export function useCostClaims(desk?: Hex) {
  const a = useV1();
  const pc = usePublicClient();
  return useQuery({
    queryKey: ["cost-claims", desk ?? null],
    enabled: !!pc && BigInt(a.costTreasury) !== 0n,
    refetchInterval: 10_000,
    queryFn: async () => {
      const c = { address: a.costTreasury, abi: costTreasuryAbi } as const;
      const r = { address: a.sarrafRegistry, abi: backingAbi } as const;
      // Whoever was ever certified keeps a vote (CostTreasury.voteNo).
      const [count, block, since, voting] = await Promise.all([
        pc!.readContract({ ...c, functionName: "claimCount" }),
        pc!.getBlock({ blockTag: "latest" }),
        desk ? pc!.readContract({ ...r, functionName: "firstCertifiedAt", args: [desk] }) : Promise.resolve(0n),
        pc!.readContract({ ...c, functionName: "votingEnabled" }),
      ]);
      const now = Number(block.timestamp);
      const ids = Array.from({ length: Math.min(Number(count), SHOWN) }, (_, i) => count - 1n - BigInt(i));
      const claims = await Promise.all(
        ids.map(async (id) => {
          const [claim, rejected, voted] = await Promise.all([
            pc!.readContract({ ...c, functionName: "claimAt", args: [id] }),
            pc!.readContract({ ...c, functionName: "isRejected", args: [id] }),
            desk ? pc!.readContract({ ...c, functionName: "hasVoted", args: [id, desk] }) : Promise.resolve(false),
          ]);
          const status = claimStatus(claim, rejected, now);
          const weight =
            claim.votable && desk && since !== 0n && status === "voting"
              ? await pc!.readContract({ ...r, functionName: "twabAt", args: [desk, claim.filedAt] })
              : 0n;
          // A long-standing desk counts one-each even with no weight.
          const counted =
            claim.votable && desk && since !== 0n && status === "voting" && claim.filedAt > LONG_STANDING
              ? await pc!.readContract({ ...r, functionName: "wasStanding", args: [desk, claim.filedAt, claim.filedAt - LONG_STANDING] })
              : false;
          return { id, ...claim, rejected, voted, status, canVote: (weight > 0n || counted) && !voted };
        }),
      );
      return { claims, voting };
    },
  });
}

export function useRefreshClaims() {
  const qc = useQueryClient();
  return () => {
    for (const k of ["cost-claims", "cost-treasury"]) void qc.invalidateQueries({ queryKey: [k] });
  };
}

export type Claim = NonNullable<ReturnType<typeof useCostClaims>["data"]>["claims"][number];

function ClaimItem({ claim: c, action }: { claim: Claim; action?: (c: Claim) => ReactNode }) {
  const t = useTranslations("claims");
  const a = useV1();
  const date = useFeeDate();
  const tx = useTx();
  const refresh = useRefreshClaims();
  const href = safeLink(c.link);
  const busy = tx.state.status === "pending";
  const status =
    c.status === "voting"
      ? t(c.votable ? "voting" : "waiting", { date: date(Number(c.filedAt) + VOTING_DAYS * 86_400) })
      : c.status === "owed"
        ? t("owed", { amount: usdt(c.amount - c.paid) })
        : t(c.status);
  return (
    <li className="border-t border-border py-sm first:border-t-0" data-testid="cost-claim">
      <div className="flex flex-wrap items-baseline justify-between gap-x-md">
        <span className="font-bold text-foreground" dir="ltr">{`#${c.id + 1n} · ${num(c.amount)} USDT`}</span>
        <span className={c.status === "rejected" ? "text-danger" : "text-muted"} data-testid="claim-status">{status}</span>
      </div>
      {c.note ? <p className="text-foreground" dir="auto">{c.note}</p> : null}
      {href ? (
        <a className="underline" href={href} target="_blank" rel="noreferrer noopener">{t("document")}</a>
      ) : (
        <p dir="ltr" className="break-all text-muted">{c.link}</p>
      )}
      <p className="text-xs text-muted">{t("fingerprint")} <span dir="ltr" className="break-all">{c.docHash}</span></p>
      {c.votable ? <p className="text-xs text-muted">{t("noShare", { share: iso(`${noShare(c.no, c.totalBacking)}%`) })}</p> : null}
      {c.votable && c.standing >= MIN_STANDING ? (
        <p className="text-xs text-muted" data-testid="claim-count">{t("countShare", { no: c.noStanding, total: c.standing })}</p>
      ) : null}
      {c.voted ? <p className="text-xs font-medium text-foreground">{t("youVotedNo")}</p> : null}
      {c.canVote ? (
        <button
          type="button"
          className={`${btn2Cls} mt-xs`}
          data-testid="claim-vote-no"
          disabled={busy}
          onClick={async () => {
            await tx.send({ address: a.costTreasury, abi: costTreasuryAbi, functionName: "voteNo", args: [c.id] });
            refresh();
          }}
        >
          {t("voteNo")}
        </button>
      ) : null}
      {action?.(c)}
      <TxStatus state={tx.state} />
    </li>
  );
}

/** `action`: what the maintainer's screen offers under each claim. */
export function ClaimList({ claims, action }: { claims: Claim[]; action?: (c: Claim) => ReactNode }) {
  const t = useTranslations("claims");
  if (!claims.length) return <Msg>{t("none")}</Msg>;
  return (
    <ul className="text-sm">
      {claims.map((c) => (
        <ClaimItem key={String(c.id)} claim={c} action={action} />
      ))}
    </ul>
  );
}

/** The desk's view: every claim with its document, and the "no" vote once voting is on. */
export function CostClaimsCard({ desk }: { desk: Hex | undefined }) {
  const t = useTranslations("claims");
  const q = useCostClaims(desk);
  if (!desk || !q.data) return null;
  return (
    <Card title={t("title")} hint={t(q.data.voting ? "hint" : "hintPublic", { days: VOTING_DAYS })}>
      <div data-testid="cost-claims-card">
        <ClaimList claims={q.data.claims} />
      </div>
    </Card>
  );
}

/** Shown to a desk that still has a say on an open claim: silence passes. */
export function ClaimVoteNotice({ desk }: { desk: Hex | undefined }) {
  const t = useTranslations("claims");
  const q = useCostClaims(desk);
  if (!desk || !q.data?.claims.some((c) => c.canVote)) return null;
  return (
    <div data-testid="claim-vote-notice">
      <Msg>{t("notice", { days: VOTING_DAYS })}</Msg>
    </div>
  );
}
