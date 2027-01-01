"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { Msg, btnCls } from "@/components/v1d-ui";
import { Toman, useTomanErrorText } from "@/components/toman/ui";
import { useTomanSigner, type LedgerEntry } from "@/lib/toman/api";

function useRun() {
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await f();
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

/** Counted once both sides signed; hawala read on chain counts on the representative's signature alone. */
const counts = (e: LedgerEntry) => e.fact === true || (e.signedBy.representative && (e.signedBy.sarraf || e.onChain === true));

function EntryRows({ entries, testId, me }: { entries: LedgerEntry[]; testId: string; me: "representative" | "sarraf" }) {
  const t = useTranslations("toman.ledger");
  const locale = useLocale();
  return (
    <ul className="divide-y divide-border">
      {entries.map((e) => (
        <li
          key={e.hash}
          data-testid={testId}
          data-signed-rep={e.signedBy.representative ? "1" : "0"}
          data-signed-sarraf={e.signedBy.sarraf ? "1" : "0"}
          className="flex flex-wrap items-center justify-between gap-sm py-sm text-sm"
        >
          <span>
            <span className="block text-foreground">{t(`kind.${e.kind}` as "kind.pay")}</span>
            {e.onChain ? <span className="block text-xs text-muted">{t("onChain")}</span> : null}
            <span className="block text-xs text-muted">{new Date(e.createdAt * 1000).toLocaleString(locale)}</span>
          </span>
          <span className="text-end">
            <span className="block font-medium">
              <Toman value={e.amount} />
            </span>
            <span className="block text-xs text-muted">
              {counts(e) ? t("counted") : (me === "representative" ? e.signedBy.representative : e.signedBy.sarraf) ? t("waitingOther") : t("waitingYou")}
            </span>
          </span>
          {e.unconfirmed ? (
            <span className="w-full text-xs text-danger" data-testid="entry-unconfirmed">
              {t("unconfirmed")}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** How many entries nobody confirmed are listed, the newest first. */
const SHOW_UNCONFIRMED = 10;

/** The entries one side still has to sign, the button that signs them all, and the toman nobody confirmed (counted, but worth a question). */
export function SignEntries({ rep, side, entries, testId, buttonId }: { rep: Hex; side: "representative" | "sarraf"; entries: LedgerEntry[]; testId: string; buttonId: string }) {
  const t = useTranslations("toman.ledger");
  const signer = useTomanSigner();
  const { busy, error, run } = useRun();
  const open = entries.filter((e) => !counts(e));
  const mine = open.filter((e) => !(side === "representative" ? e.signedBy.representative : e.signedBy.sarraf));
  const silent = entries.filter((e) => e.unconfirmed && counts(e)).sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq);
  return (
    <div className="flex flex-col gap-sm">
      {open.length ? (
        <>
          <p className="text-sm font-medium text-foreground">{t("unsigned")}</p>
          <EntryRows entries={open} testId={testId} me={side} />
          {mine.length ? (
            <button type="button" className={btnCls} data-testid={buttonId} disabled={busy} onClick={() => run(async () => (await signer.signEntries(rep, mine.slice(0, 50).map((e) => e.hash))))}>
              {t("sign", { n: mine.length })}
            </button>
          ) : null}
          <p className="text-xs text-muted">{t("whySign")}</p>
          {error ? <Msg tone="danger">{error}</Msg> : null}
        </>
      ) : (
        <p className="text-xs text-muted">{t("allSigned")}</p>
      )}
      {silent.length ? (
        <>
          <p className="text-sm font-medium text-foreground">{t("unconfirmedTitle")}</p>
          <EntryRows entries={silent.slice(0, SHOW_UNCONFIRMED)} testId={`${testId}-silent`} me={side} />
        </>
      ) : null}
    </div>
  );
}

