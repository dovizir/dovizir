"use client";

import { useTranslations } from "next-intl";
import { useAccount, useReadContracts } from "wagmi";
import { tomanEscrowAbi, trancheId } from "@dovizir/sdk";
import type { Hex } from "viem";
import { Claim } from "@/components/claim";
import { TxStatus } from "@/components/v1d-ui";
import { useSarrafList } from "@/lib/hooks";
import { TOMAN, TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";
import { useTx } from "@/lib/v1d/use-v1d";

/**
 * Hawala a toman deal could not put into this account when it ended (a wallet
 * at its limit, or without saved recovery words) waits in the escrow until it
 * is taken. Read from the chain itself: no sign-in, and nobody else is asked.
 */
export function TomanOwed() {
  const t = useTranslations("toman.answer");
  const { address } = useAccount();
  // A sarraf's own hawala too: its tranche is its address.
  const sarrafs = [...new Set([...useSarrafList(), ...(address ? [address.toLowerCase() as Hex] : [])])];
  const q = useReadContracts({
    contracts: sarrafs.map((s) => ({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "owed", args: [address, trancheId(s)] }) as const),
    query: { enabled: TOMAN && !!address, refetchInterval: 60_000 },
  });
  const owed = sarrafs.map((s, i) => ({ id: trancheId(s), amount: (q.data?.[i]?.result as bigint | undefined) ?? 0n })).filter((x) => x.amount > 0n);
  return (
    <>
      {owed.map((x) => (
        <Owed key={`${x.id}-${x.amount}`} id={x.id} amount={x.amount} title={t("owedTitle")} hint={t("owedHint")} onTaken={() => q.refetch()} />
      ))}
    </>
  );
}

function Owed({ id, amount, title, hint, onTaken }: { id: bigint; amount: bigint; title: string; hint: string; onTaken: () => Promise<unknown> }) {
  const tx = useTx();
  async function take(part: bigint) {
    if (await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "claim", args: [id, part] })) await onTaken();
  }
  return (
    <Claim title={title} hint={hint} owed={amount} testId="toman-claim" busy={tx.state.status === "pending"} onClaim={(part) => void take(part)}>
      {tx.state.status === "error" || tx.state.status === "pending" ? <TxStatus state={tx.state} /> : null}
    </Claim>
  );
}
