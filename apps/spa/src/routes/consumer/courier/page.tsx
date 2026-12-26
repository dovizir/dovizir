"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import type { PublicClient } from "viem";
import { iouTokenAbi } from "@dovizir/sdk";
import { readNoteOnchain, relayAbi } from "@/lib/courier/relay";
import { useAddresses } from "@/lib/hooks/use-addresses";
import {
  useCourierConfig,
  useCourierSettlement,
  useCourierStore,
  useMe,
  useNowS,
  useOfflineSync,
  usePayeeProfile,
} from "@/lib/courier/hooks";
import { allowanceOf, isUnsettled } from "@/lib/courier/limits";
import { offlineSigner } from "@/lib/courier/offline";
import { updateOutbox } from "@/lib/courier/store";
import { parseNoteInput } from "@/lib/courier/codec";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { NoteRow, OfflineAllowanceCard, OnlineBadge, PromiseBanner, UnsettledNotes } from "@/components/v11-courier";

/** v1.1 courier hub: opt-in, the two flows, and both note lists. */
export default function CourierHubPage() {
  const t = useTranslations("v11courier");
  const cfg = useCourierConfig();
  const { online } = useCourierSettlement();
  const { inbox, outbox } = useCourierStore();
  const signer = offlineSigner();
  const me = useMe();
  const profile = usePayeeProfile(me);
  const nowS = useNowS();
  const mine = (a: string) => !!me && a.toLowerCase() === me.toLowerCase();
  // Unsettled = what this phone still risks; the rest is history.
  const unsettled = useMemo(() => inbox.filter((i) => mine(i.to) && isUnsettled(i, nowS)), [inbox, me, nowS]); // eslint-disable-line react-hooks/exhaustive-deps
  const history = useMemo(() => inbox.filter((i) => !unsettled.includes(i)), [inbox, unsettled]);
  const allowance = useMemo(() => allowanceOf({ profile, inbox, account: me, nowS }), [profile, inbox, me, nowS]);

  return (
    <div className="flex flex-col gap-xl">
      <div className="flex items-center justify-between gap-md">
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <OnlineBadge online={online} />
      </div>
      <p className="text-sm text-muted">{t("intro")}</p>
      {!cfg.deployed ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("notDeployed")}</p>
      ) : !signer ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("noWallet")}</p>
      ) : (
        <EnableCard online={online} />
      )}

      <div className="grid grid-cols-2 gap-md">
        <Link
          href="/courier/pay"
          data-testid="courier-pay"
          className="rounded-md bg-primary p-lg text-center text-sm font-bold text-primary-foreground shadow-sm"
        >
          {t("payOffline")}
        </Link>
        <Link
          href="/courier/receive"
          data-testid="courier-receive"
          className="rounded-md bg-surface p-lg text-center text-sm font-bold text-foreground shadow-sm"
        >
          {t("receiveOffline")}
        </Link>
      </div>

      <PromiseBanner />

      {me && <OfflineAllowanceCard allowance={allowance} profile={profile} />}
      {unsettled.some((i) => i.status === "words") && <RecipientBlockedNote self />}
      {me && <UnsettledNotes items={unsettled} nowS={nowS} />}

      <section>
        <h2 className="mb-md text-lg font-medium text-foreground">{me ? t("limits.historyTitle") : t("inboxTitle")}</h2>
        {history.length === 0 ? (
          <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("empty")}</p>
        ) : (
          <ul className="divide-y divide-border rounded-md bg-surface shadow-sm">
            {history.map((i) => (
              <NoteRow key={i.key} amount={i.amount} counterparty={i.from} validBefore={i.validBefore} status={i.status} unverifiedPayer={i.payerProven === false} />
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="mb-md text-lg font-medium text-foreground">{t("outboxTitle")}</h2>
        {outbox.length === 0 ? (
          <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("empty")}</p>
        ) : (
          <ul className="divide-y divide-border rounded-md bg-surface shadow-sm">
            {outbox.map((o) => (
              <NoteRow
                key={o.key}
                amount={o.amount}
                counterparty={o.to}
                handle={o.toHandle}
                validBefore={o.validBefore}
                status={o.status}
                outgoing
                action={o.status === "pending" && online ? <CancelButton noteText={o.note} noteKey={o.key} /> : undefined}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function EnableCard({ online }: { online: boolean }) {
  const t = useTranslations("v11courier");
  const { optedIn, refetchOptIn } = useOfflineSync();
  const { isConnected } = useAccount();
  const { addresses } = useAddresses();
  const cfg = useCourierConfig();
  const { writeContractAsync } = useWriteContract();
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");

  if (optedIn) {
    return (
      <p data-testid="courier-enabled" className="rounded-md bg-success/10 p-lg text-sm font-medium text-success">
        ✓ {t("enabled")}
      </p>
    );
  }
  async function enable() {
    setState("busy");
    try {
      await writeContractAsync({
        address: addresses.iouToken,
        abi: iouTokenAbi,
        functionName: "setApprovalForAll",
        args: [cfg.relay, true],
      });
      await refetchOptIn();
      setState("idle");
    } catch {
      setState("error");
    }
  }
  return (
    <section data-testid="courier-enable" className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
      <p className="text-base font-bold text-foreground">{t("enableTitle")}</p>
      <p className="text-sm text-muted">{t("enableBody")}</p>
      {!online || !isConnected ? (
        <p className="text-xs text-muted">{t("needOnlineToEnable")}</p>
      ) : (
        <button
          type="button"
          onClick={enable}
          disabled={state === "busy"}
          className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground disabled:opacity-50"
        >
          {state === "busy" ? t("enabling") : t("enableButton")}
        </button>
      )}
      {state === "error" && <p className="text-xs text-danger">{t("enableFailed")}</p>}
    </section>
  );
}

function CancelButton({ noteText, noteKey }: { noteText: string; noteKey: string }) {
  const t = useTranslations("v11courier");
  const { writeContractAsync } = useWriteContract();
  const client = usePublicClient() as PublicClient | undefined;
  const [busy, setBusy] = useState(false);
  async function cancel() {
    setBusy(true);
    try {
      const n = parseNoteInput(noteText);
      const tx = await writeContractAsync({ address: n.relay, abi: relayAbi, functionName: "cancelAuthorization", args: [n.auth.nonce] });
      // The payee may have relayed first (the cancel then reverts inside an
      // included userop): only the chain says who won. "settled" or
      // "canceled", never "canceled" on a hash alone.
      if (!client) return;
      await client.waitForTransactionReceipt({ hash: tx });
      const after = await readNoteOnchain(client, n);
      if (after.state === "canceled") await updateOutbox(noteKey, { status: "canceled" });
      else if (after.state === "relayed") await updateOutbox(noteKey, { status: "settled" });
    } catch {
      /* stays pending; the settlement loop re-reads the chain */
    } finally {
      setBusy(false);
    }
  }
  return (
    <button
      type="button"
      onClick={cancel}
      disabled={busy}
      className="self-start rounded-pill border border-danger px-lg py-xs text-xs font-medium text-danger disabled:opacity-50"
    >
      {busy ? t("canceling") : t("cancelNote")}
    </button>
  );
}
