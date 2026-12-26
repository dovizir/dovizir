"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount, useWriteContract } from "wagmi";
import { zeroAddress, type Hex } from "viem";
import { useQueryClient } from "@tanstack/react-query";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { memberLeaveAbi } from "@/lib/v1c/abis";
import { useSponsorCheck } from "@/lib/v1c/hooks";
import { setJoinedSarraf } from "@/lib/embedded/account";
import { sarrafSlug } from "@dovizir/sdk";
import { useSarrafBySlug } from "@/lib/directory";
// @ts-expect-error — plain-JS module, tested standalone (sponsor-check.test.mjs)
import { confirmMatches } from "@/lib/onboarding/sponsor-check.mjs";
import { useSarrafLabel } from "@/components/v1leave-sponsor-warning";

const card = "flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card";
/** The slug in what was typed: a bare slug or a whole invite link. */
const slugIn = (v: string) => /(?:^|sarraf=)(s-[0-9a-f]{12})(?![0-9a-f])/.exec(v.trim())?.[1] ?? null;

/**
 * "Leave this sarraf" (MemberRegistry.leave). Strong confirmation: the
 * consequences are listed, and the user must type the confirmation word.
 * The next sarraf (who alone may add the account back for 72h) is prefilled
 * with the invited sarraf when another one grabbed the account.
 */
export function V1leaveSection() {
  const t = useTranslations("v1leave");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const { status, sponsor, invited } = useSponsorCheck();
  const label = useSarrafLabel(sponsor);
  const { writeContractAsync } = useWriteContract();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [next, setNext] = useState(status === "mismatch" && invited ? sarrafSlug(invited) : "");
  const [typed, setTyped] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");

  const nextSlug = slugIn(next);
  const found = useSarrafBySlug(nextSlug);
  if (addresses.memberRegistry === zeroAddress || !address) return null;
  if (state === "done") {
    return (
      <section id="leave" className={card}>
        <h2 className="text-base font-medium text-foreground">{t("sectionTitle")}</h2>
        <p className="rounded-md bg-success/10 p-md text-sm text-success">{t("left")}</p>
      </section>
    );
  }
  if (!sponsor) {
    return (
      <section id="leave" className={card}>
        <h2 className="text-base font-medium text-foreground">{t("sectionTitle")}</h2>
        <p className="text-sm text-muted">{t("noSarraf")}</p>
      </section>
    );
  }

  const nextAddress = next.trim() === "" ? zeroAddress : nextSlug ? found.data?.address : undefined;
  const nextOk = !!nextAddress && nextAddress.toLowerCase() !== sponsor.toLowerCase();
  const confirmed = confirmMatches(typed, t("confirmWord"));

  async function leave() {
    setState("busy");
    try {
      const nextSarraf = nextAddress as Hex;
      await writeContractAsync({ address: addresses.memberRegistry, abi: memberLeaveAbi, functionName: "leave", args: [nextSarraf] });
      // The next sarraf is now the one this device "joined": its approval
      // (not the old sponsor's) is what the recovery opt-in will follow.
      if (nextSarraf !== zeroAddress) setJoinedSarraf(nextSarraf);
      await qc.invalidateQueries();
      setState("done");
    } catch {
      setState("error");
    }
  }

  return (
    <section id="leave" className={card}>
      <h2 className="text-base font-medium text-foreground">{t("sectionTitle")}</h2>
      <p className="text-sm text-muted">{t("currentSarraf", { sarraf: label })}</p>
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded-pill border border-danger py-sm text-sm font-medium text-danger"
        >
          {t("leaveCta")}
        </button>
      ) : (
        <div role="alertdialog" aria-labelledby="leave-title" className="flex flex-col gap-md rounded-md border-2 border-danger p-lg">
          <h3 id="leave-title" className="text-base font-bold text-danger">{t("confirmTitle", { sarraf: label })}</h3>
          <ul className="flex list-disc flex-col gap-xs ps-lg text-sm text-foreground">
            <li>{t("consequenceBalance", { sarraf: label })}</li>
            <li>{t("consequenceHandle")}</li>
            <li>{t("consequenceKyc")}</li>
            <li>{t("consequenceRecovery")}</li>
            <li>{t("consequenceGas")}</li>
            <li>{t("consequenceRejoin")}</li>
          </ul>
          <label htmlFor="leave-next" className="text-sm font-medium text-muted">{t("nextLabel")}</label>
          <input
            id="leave-next"
            dir="ltr"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            placeholder="s-…"
            className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-xs text-foreground outline-none focus:border-focus"
          />
          {!nextOk && !found.isLoading && <p className="text-xs text-danger">{t("nextInvalid")}</p>}
          <label htmlFor="leave-confirm" className="text-sm font-medium text-muted">
            {t("typeToConfirm", { word: t("confirmWord") })}
          </label>
          <input
            id="leave-confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            className="w-full rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none focus:border-focus"
          />
          {state === "error" && <p className="text-sm text-danger">{t("failed")}</p>}
          <button
            type="button"
            onClick={leave}
            disabled={!confirmed || !nextOk || state === "busy"}
            className="rounded-pill bg-danger py-md text-sm font-bold text-white disabled:opacity-50"
          >
            {state === "busy" ? t("leaving") : t("confirmButton", { sarraf: label })}
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setTyped("");
            }}
            className="text-sm font-medium text-primary"
          >
            {t("keep")}
          </button>
        </div>
      )}
    </section>
  );
}
