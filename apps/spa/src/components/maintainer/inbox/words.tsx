/** The sentences of a decision. Numbers from the server are parsed first: a malformed one prints as a dash. */
import type { ReactNode } from "react";
import { formatEther } from "viem";
import { useLocale, useTranslations } from "next-intl";
import { getChain, MAINTAINER_DECISION_KINDS, type MaintainerDecision } from "@dovizir/sdk";
import { UnitMark } from "@/components/unit-mark";
import { groupUsdt } from "@/lib/v1d/desk-math";
import { short } from "@/lib/v1d/use-v1d";
import { detailsChangedAt, digits, isReserve, known, PAYERS, plainText, RULES, SERVICES, timeLeft } from "@/lib/maintainer/decisions";

const COIN = getChain().nativeCurrency.symbol;
const DASH = "—";

/** An amount of hawala: the figure with Dovizir's mark. */
export const hawala = (chunks: ReactNode) => (
  <span className="whitespace-nowrap">
    <bdi dir="ltr">{chunks}</bdi> <UnitMark />
  </span>
);

/** Prints unix seconds. A time no clock reaches prints as a dash: the formatter would throw and take the page with it. */
export function useWhen() {
  const locale = useLocale();
  return (at: number) => {
    const date = new Date(at * 1000);
    return Number.isNaN(date.getTime()) ? DASH : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
  };
}

const usdt = (v?: string) => { const n = digits(v); return n === null ? DASH : groupUsdt(n); };
const coin = (v?: string) => { const n = digits(v); return n === null ? DASH : Number(formatEther(n)).toLocaleString("en-US", { maximumFractionDigits: 2 }); };
const count = (v?: string) => { const n = digits(v); return n === null ? DASH : n.toLocaleString("en-US"); };
const time = (v?: string) => Number(digits(v) ?? NaN);
const span = (v?: string) => { const n = digits(v); return n === null ? DASH : String(n / 3600n || 1n); };

/** A machine name this app has no words for yet. */
export const Code = ({ children }: { children: unknown }) => <bdi dir="ltr" className="break-all">{plainText(children, 60) || DASH}</bdi>;

/** What it is, in a few words: for unusual activity, the rule that warned. */
export function Title({ d }: { d: MaintainerDecision }) {
  const t = useTranslations("maintainer");
  const kind = known(MAINTAINER_DECISION_KINDS, d.kind);
  if (!kind) return <Code>{d.kind}</Code>;
  if (detailsChangedAt(d) !== null) return <>{t("kind.business-changed")}</>;
  if (kind !== "suspicious") return <>{t(`kind.${kind}`)}</>;
  const rule = known(RULES, d.ref);
  return rule ? <>{t(`rule.${rule}`)}</> : <>{t("kind.suspicious")}: <Code>{d.ref}</Code></>;
}

/** Why it is here, in a sentence or two. */
export function Why({ d }: { d: MaintainerDecision }) {
  const t = useTranslations("maintainer.why");
  const when = useWhen();
  const f = d.facts;
  const ref = plainText(d.ref, 60);
  switch (d.kind) {
    case "business-check": {
      const values = { backing: usdt(f.backing), minimum: usdt(f.minimum) };
      // Opened by the details it sent, perhaps long before its backing is enough.
      return <>{f.changedAt ? t("businessSent", { ...values, date: when(time(f.changedAt)) }) : t("businessCheck", values)}</>;
    }
    case "business-recheck": {
      const date = when(time(f.approvedAt));
      if (detailsChangedAt(d) === null) return <>{t("businessRecheck", { date })}</>;
      return <>{t(f.deleted === "1" ? "businessDeleted" : "businessChanged", { date, changed: when(time(f.changedAt)) })}</>;
    }
    case "order-appeal":
      return (
        <>
          {f.stage === "unjudged"
            ? t.rich("orderUnjudged", { id: ref, amount: usdt(f.amount), sum: hawala })
            : t.rich("orderAppeal", { id: ref, amount: usdt(f.amount), toBuyer: usdt(f.toBuyer), sum: hawala })}
        </>
      );
    case "cost-claim": {
      const id = digits(d.ref);
      const values = { id: id === null ? DASH : String(id + 1n), amount: usdt(f.amount) };
      return <>{f.state === "voted-down" ? t("costRejected", values) : t("costPayable", { ...values, payable: usdt(f.payable) })}</>;
    }
    case "gas-low": {
      const role = known(PAYERS, d.ref);
      const balance = digits(f.balance);
      const burn = digits(f.burnPerDay);
      return (
        <>
          {t("gasLow", { role: role ? t(`role.${role}`) : ref, balance: coin(f.balance), minimum: coin(f.minimum), coin: COIN })}
          {balance !== null && burn ? <> {t("gasDays", { days: String(balance / burn) })}</> : null}
        </>
      );
    }
    case "suspicious": {
      const hours = span(f.windowS);
      switch (known(RULES, d.ref)) {
        case "redeem-burst":
          return (
            <>
              {t.rich("redeemBurst", { amount: usdt(f.amount), holders: count(f.holders), hours, sum: hawala })}
              {digits(f.sharePct) !== null ? <> {t("redeemShare", { share: count(f.sharePct) })}</> : null}
            </>
          );
        case "new-accounts":
          return <>{t("newAccounts", { accounts: count(f.accounts), hours, usual: count(f.usualPerDay) })}</>;
        case "judge-refusals":
          return <>{t("judgeRefusals", { deals: count(f.deals), days: count(String((digits(f.windowS) ?? 0n) / 86_400n)) })}</>;
        case "judge-refused":
          return <>{t("judgeRefused", { refusers: count(f.refusers), days: count(String((digits(f.windowS) ?? 0n) / 86_400n)) })}</>;
        case "sponsored-gas":
          return (
            <>
              {t("sponsoredGas", { amount: coin(f.wei), coin: COIN, hours, usual: coin(f.usualWeiPerHour) })} {t(d.subject ? "gasFromSarraf" : "gasFromOwn")}
            </>
          );
        default:
          return <>{t("otherPattern", { rule: ref })}</>;
      }
    }
    case "health": {
      const service = known(SERVICES, d.ref);
      return (
        <>
          {t("health", { service: service ? t(`service.${service}`) : t("service.other", { name: ref || DASH }) })}
          {digits(f.since) ? <> {t("since", { date: when(time(f.since)) })}</> : null}
        </>
      );
    }
    default:
      return null;
  }
}

/** The server's name for it (the desk's own words), or the address. */
export function Subject({ d }: { d: MaintainerDecision }) {
  const name = plainText(d.facts.name, 80);
  if (name) return <bdi>{name}</bdi>;
  return d.subject && !isReserve(d) ? <bdi dir="ltr" className="font-mono">{short(d.subject)}</bdi> : null;
}

export function Chips({ d, now }: { d: MaintainerDecision; now: number }) {
  const t = useTranslations("maintainer.inbox");
  const left = d.dueAt !== null && d.closedAt === null ? timeLeft(d.dueAt, now) : null;
  if (d.urgency !== "urgent" && !left && !d.acknowledgedAt) return null;
  const chip = "rounded-pill px-sm py-[2px] text-xs font-medium";
  return (
    <span className="flex flex-wrap gap-xs">
      {d.urgency === "urgent" && d.closedAt === null ? <span className={`${chip} bg-danger/10 text-danger`}>{t("urgent")}</span> : null}
      {left ? (
        <span className={`${chip} ${left.key === "days" ? "bg-surface-alt text-muted" : "bg-danger/10 text-danger"}`}>{t(`left.${left.key}`, { n: String(left.n) })}</span>
      ) : null}
      {d.acknowledgedAt && d.closedAt === null ? <span className={`${chip} bg-surface-alt text-muted`}>{t("seen")}</span> : null}
    </span>
  );
}
