import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import Link from "next/link";
import { getChain } from "@dovizir/sdk";
import { useSarrafState } from "@/components/v1d-ledger";
import { useBackupState } from "@/lib/recovery/state";
import { registryAbi } from "@/lib/v1d/abi";
import { fmt6, useV1 } from "@/lib/v1d/use-v1d";
import { indexer } from "@/lib/indexer";
import { ramp } from "@/lib/ramp";
import { CORRIDORS } from "@/lib/fiat";
import { helpHref } from "@/lib/v1help/articles";
import {
  certDetail,
  checklistComplete,
  deskChecklist,
  dismissChecklist,
  etaParts,
  formatNative,
  gasDetail,
  isChecklistDismissed,
  wasInviteShared,
  type ChecklistInput,
  type StepId,
  type StepStatus,
} from "@/lib/v1help/checklist";

const STEP_HELP: Record<StepId, string> = {
  account: "start",
  gas: "start",
  words: "start",
  backing: "backing",
  certified: "backing",
  rates: "rates",
  invite: "invite",
  member: "invite",
};

const STEP_ACTION: Partial<Record<StepId, string>> = {
  gas: "/desk/counter",
  words: "/desk/account-recovery#words",
  backing: "#become",
  certified: "#become",
  rates: "/desk/rates",
  invite: "/desk/members#invite",
  member: "/desk/members",
};

function useNowSeconds(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** Live reads behind the checklist. null while the essentials are loading. */
function useChecklistInput(): ChecklistInput | null {
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const s = useSarrafState().data;
  const now = useNowSeconds();
  const chain = getChain();
  const hasWords = useBackupState().data?.hasWords;

  const native = useQuery({
    queryKey: ["help-native", address],
    enabled: !!address && !!pc,
    refetchInterval: 30_000,
    retry: 1,
    queryFn: () => pc!.getBalance({ address: address! }),
  });
  const twabWin = useQuery({
    queryKey: ["help-twab-window", a.sarrafRegistry],
    enabled: !!pc,
    staleTime: Infinity,
    retry: 1,
    queryFn: () => pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "TWAB_WINDOW" }),
  });
  const rates = useQuery({
    queryKey: ["help-rates", address],
    enabled: !!address,
    refetchInterval: 60_000,
    retry: 0,
    queryFn: async () => {
      const got = await Promise.all(CORRIDORS.map((f) => ramp.getRate(address!, f).catch(() => null)));
      return got.some((r) => !!r);
    },
  });
  const members = useQuery({
    queryKey: ["help-members", address],
    enabled: !!address,
    refetchInterval: 30_000,
    retry: 0,
    queryFn: ({ signal }) => indexer.sarraf(address!, signal).then((v) => v.memberCount ?? 0),
  });

  if (!address || !s) return null;
  return {
    address,
    nativeBalance: native.data,
    chainId: chain.id,
    hasWords: hasWords === true,
    certified: s.certified,
    backing: s.supply,
    twab: s.twab,
    floor: s.entry, // max(floor, MIN_ENTRY_TWAB): what evaluate() needs
    twabWindow: Number(twabWin.data ?? 7n * 86400n),
    lastEvaluatedAt: s.last,
    now,
    ratesPosted: rates.data === true,
    inviteShared: wasInviteShared(address),
    memberCount: members.data ?? 0,
  };
}

function Mark({ status }: { status: StepStatus }) {
  const base = "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold";
  if (status === "done") return <span className={`${base} bg-success text-white`} aria-hidden>✓</span>;
  if (status === "waiting") return <span className={`${base} bg-warning/20 text-warning-ink`} aria-hidden>⏳</span>;
  return <span className={`${base} border-2 ${status === "locked" ? "border-border" : "border-primary"}`} aria-hidden />;
}

/** Desk dashboard: first-run checklist that ticks itself from live state. */
export function FirstRunChecklist() {
  const t = useTranslations("v1help.checklist");
  const input = useChecklistInput();
  const [dismissed, setDismissed] = useState(false);
  if (!input || !input.address) return null;
  if (dismissed || isChecklistDismissed(input.address)) return null;

  const steps = deskChecklist(input);
  const complete = checklistComplete(steps);
  const done = steps.filter((s) => s.status === "done").length;
  const coin = getChain().nativeCurrency.symbol;

  const eta = (secs: number) => {
    const p = etaParts(secs);
    if (p.days > 0) return t("etaDays", { days: p.days, hours: p.hours });
    if (p.hours > 0) return t("etaHours", { hours: p.hours });
    return t("etaMinutes");
  };

  function hint(id: StepId, status: StepStatus): string | null {
    switch (id) {
      case "account":
        return status === "done" ? null : t("accountHint");
      case "gas": {
        const g = gasDetail(input!);
        if (!g) return null;
        if (g.kind === "sponsored") return t("gasSponsored");
        // LTR isolates (LRI…PDI) keep "1.5 CELO" in order inside RTL sentences;
        // in gasHintMin the pair spans "{min} {coin}".
        const balance = `⁦${formatNative(g.balance)} ${coin}⁩`;
        return g.min !== undefined
          ? t("gasHintMin", { min: `⁦${formatNative(g.min)}`, coin: `${coin}⁩`, balance })
          : t("gasHint", { coin, balance });
      }
      case "words":
        return status === "done" ? null : t("wordsHint");
      case "backing":
        return status === "done" ? null : t("backingHint");
      case "certified": {
        const c = certDetail(input!);
        if (c.kind === "done") return null;
        if (c.kind === "noBacking") return t("certNoBacking");
        if (c.kind === "short") return t("certShort", { floor: fmt6(c.floor) });
        if (c.kind === "waiting") return t("certWaiting", { eta: eta(c.secondsLeft) });
        if (c.kind === "cooldown") return t("certCooldown", { eta: eta(c.secondsLeft) });
        return t("certReady");
      }
      case "rates":
        return status === "done" ? null : t("ratesHint");
      case "invite":
        return status === "done" ? null : t("inviteHint");
      case "member":
        return status === "done" ? null : status === "locked" ? t("memberHintLocked") : t("memberHint");
    }
  }

  const actionLabel: Partial<Record<StepId, string>> = {
    gas: t("gasAction"),
    words: t("wordsAction"),
    backing: t("backingAction"),
    certified: t("certAction"),
    rates: t("ratesAction"),
    invite: t("inviteAction"),
    member: t("memberAction"),
  };

  return (
    <section className="rounded-lg bg-surface p-lg shadow-card" data-testid="desk-checklist">
      <div className="mb-md flex items-start justify-between gap-md">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t("title")}</h2>
          <p className="text-xs text-muted">{complete ? t("allDone") : t("subtitle")}</p>
        </div>
        <span className="shrink-0 rounded-pill bg-primary/10 px-md py-[3px] text-xs font-semibold text-primary">
          {t("progress", { done, total: steps.length })}
        </span>
      </div>
      <ol className="flex flex-col divide-y divide-border">
        {steps.map((s) => {
          const h = hint(s.id, s.status);
          const action = STEP_ACTION[s.id];
          const showAction =
            action &&
            s.status !== "done" &&
            s.status !== "locked" &&
            !(s.id === "certified" && certDetail(input).kind !== "ready") &&
            !(s.id === "gas" && gasDetail(input)?.kind === "sponsored");
          return (
            <li key={s.id} className="flex items-start gap-md py-sm" data-step={s.id} data-status={s.status}>
              <Mark status={s.status} />
              <div className="min-w-0 flex-1">
                <p className={`text-sm font-medium ${s.status === "done" ? "text-muted line-through" : "text-foreground"}`}>
                  {/* the title names CELO; on another chain (qa anvil) say that chain's coin */}
                  {s.id === "gas" ? t("gas").replace("CELO", coin) : t(s.id)}
                </p>
                {h ? <p className="mt-[2px] text-xs text-muted">{h}</p> : null}
                <div className="mt-xs flex flex-wrap items-center gap-md text-xs">
                  {showAction ? (
                    action!.startsWith("#") ? (
                      <a href={action} className="tap-link -my-[13px] font-semibold text-primary">{actionLabel[s.id]}</a>
                    ) : (
                      <Link href={action!} className="tap-link -my-[13px] font-semibold text-primary">{actionLabel[s.id]}</Link>
                    )
                  ) : null}
                  {s.status !== "done" ? (
                    <Link href={helpHref("desk", STEP_HELP[s.id])} className="tap-link -my-[13px] text-muted underline">
                      {t("how")}
                    </Link>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {complete ? (
        <button
          type="button"
          className="mt-md rounded-md border border-border px-lg py-sm text-sm font-medium text-foreground"
          onClick={() => {
            dismissChecklist(input.address!);
            setDismissed(true);
          }}
        >
          {t("dismiss")}
        </button>
      ) : null}
    </section>
  );
}
