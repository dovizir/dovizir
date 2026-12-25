"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { zeroAddress } from "viem";
import { formatIou } from "@dovizir/sdk";
import { FullScreen } from "@/components/v1h-full-screen";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { indexer } from "@/lib/indexer";
import { handleRegistryAbi, memberReadAbi } from "@/lib/v1c/abis";
import { checkRecipient, loadPaid, type Paid } from "@/lib/v1h/recipient";

/**
 * Every payment passes here, however the recipient was filled in (typed, link,
 * QR): handle, FULL address and sarraf, read from the chain, with warnings for
 * a first payment and for look-alikes of people already paid.
 */
export function V1hConfirmPayment({ me, address, typedHandle, amount, memo, offline, onCancel, onConfirm }: {
  me: string;
  address: `0x${string}`;
  typedHandle: string;
  amount: bigint;
  memo: string;
  /** Offline note (v1.1 courier): no chain to check against; the full address is all there is. */
  offline?: boolean;
  onCancel: () => void;
  onConfirm: (to: Paid) => void;
}) {
  const t = useTranslations("v1h");
  const tCommon = useTranslations("common");
  const { addresses } = useAddresses();
  const client = usePublicClient();
  const [paid] = useState(() => loadPaid(me));

  const who = useQuery({
    queryKey: ["recipient", address],
    enabled: !!client,
    gcTime: 0,
    queryFn: async () => {
      const [handle, sarraf] = await Promise.all([
        client!.readContract({ address: addresses.handleRegistry, abi: handleRegistryAbi, functionName: "handleOf", args: [address] }),
        client!.readContract({ address: addresses.memberRegistry, abi: memberReadAbi, functionName: "sarrafOf", args: [address] }),
      ]);
      const name = sarraf === zeroAddress ? null : await indexer.sarrafProfile(sarraf).then((r) => r.profile?.name ?? null, () => null);
      return { handle, sarraf: sarraf === zeroAddress ? null : sarraf, sarrafName: name };
    },
  });

  const handle = typedHandle || who.data?.handle || "";
  const check = checkRecipient({ address, handle }, paid);
  const warn = check.lookalike ?? check.handleMoved;

  return (
    <FullScreen testid="confirm-payment" labelledBy="confirm-pay-title" onCancel={onCancel}>
      <h1 id="confirm-pay-title" className="font-heading text-2xl font-extrabold text-primary">{t("payCheckTitle")}</h1>
      <p dir="ltr" className="text-center text-3xl font-bold text-foreground">{formatIou(amount)} USDT</p>

      {warn && (
        <div role="alert" data-testid="lookalike-warning" className="rounded-lg border-2 border-danger bg-danger/10 p-lg">
          <p className="text-base font-bold text-danger">{check.handleMoved ? t("movedTitle") : t("lookalikeTitle")}</p>
          <p className="mt-xs text-sm text-foreground">{check.handleMoved ? t("movedBody") : t("lookalikeBody")}</p>
          {warn.handle && <p dir="ltr" className="mt-xs font-mono text-sm font-bold text-foreground">@{warn.handle}</p>}
          <p dir="ltr" className="break-all font-mono text-xs text-foreground">{warn.address}</p>
        </div>
      )}
      {check.firstTime && (
        <p data-testid="first-time" className="rounded-md bg-surface-alt p-md text-sm font-semibold text-foreground">{t("firstTime")}</p>
      )}

      <dl className="flex flex-col gap-md rounded-lg border border-border bg-surface p-lg">
        <div>
          <dt className="text-xs text-muted">{t("payHandle")}</dt>
          <dd className="text-base font-bold text-foreground">
            {handle ? <span dir="ltr">@{handle}</span> : who.isSuccess ? t("noHandle") : "…"}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("payAddress")}</dt>
          <dd dir="ltr" data-testid="confirm-address" className="break-all font-mono text-sm text-foreground">{address}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("paySarraf")}</dt>
          <dd className="text-sm text-foreground">
            {!who.data ? "…" : who.data.sarraf ? (
              <>
                {who.data.sarrafName && <span dir="auto" className="block font-bold">{who.data.sarrafName}</span>}
                <span dir="ltr" className="block break-all font-mono text-xs">{who.data.sarraf}</span>
              </>
            ) : t("noSarraf")}
          </dd>
        </div>
        {memo && (
          <div>
            <dt className="text-xs text-muted">{t("payMemo")}</dt>
            <dd dir="auto" className="break-words text-sm text-foreground">{memo}</dd>
          </div>
        )}
      </dl>
      {offline && !who.data && (
        <p data-testid="confirm-offline" className="rounded-md bg-warning/10 p-md text-sm text-foreground">{t("payOffline")}</p>
      )}
      {!offline && who.isError && <p className="text-sm text-danger">{t("lookupFailed")}</p>}

      <div className="mt-auto flex flex-col gap-sm">
        <button
          type="button"
          disabled={!who.data && !offline}
          onClick={() => onConfirm({ address, handle })}
          className={`rounded-pill py-md text-sm font-bold disabled:opacity-50 ${warn ? "border border-danger text-danger" : "bg-primary text-primary-foreground"}`}
        >
          {warn ? t("payAnyway") : t("payConfirm")}
        </button>
        <button type="button" data-safe onClick={onCancel} className="rounded-pill border border-primary py-md text-sm font-bold text-primary">
          {tCommon("cancel")}
        </button>
      </div>
    </FullScreen>
  );
}
