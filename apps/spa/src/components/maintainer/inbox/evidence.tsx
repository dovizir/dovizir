/** What the collector found on other people's pages: always plain text, never markup. */
import { useTranslations } from "next-intl";
import type { MaintainerDecision, MaintainerEvidence } from "@dovizir/sdk";
import { Card } from "@/components/v1d-ui";
import { CHECKS, evidenceLink, isBusiness, known, plainText, verdictOf, VERDICTS } from "@/lib/maintainer/decisions";
import { Code, useWhen } from "./words";

const LOOK = { ok: ["✓", "text-success"], problem: ["!", "text-danger"], unknown: ["?", "text-muted"] } as const;
const SUGGESTS = ["approve", "reject", "look"] as const;

export function Evidence({ d }: { d: MaintainerDecision }) {
  const t = useTranslations("maintainer.evidence");
  if (!d.evidence.length) return isBusiness(d.kind) && d.closedAt === null ? <Card title={t("title")}><p className="text-sm text-muted">{t("none")}</p></Card> : null;
  const rank = (e: MaintainerEvidence) => VERDICTS.indexOf(verdictOf(e));
  const suggests = known(SUGGESTS, d.recommendation);
  return (
    <Card title={t("title")} hint={t("hint")}>
      <ul className="flex flex-col divide-y divide-border" data-testid="maintainer-evidence">
        {[...d.evidence].sort((a, b) => rank(a) - rank(b)).map((e, i) => <Finding key={`${e.check}:${i}`} e={e} />)}
      </ul>
      {suggests ? <p className="mt-md rounded-md bg-surface-alt p-md text-sm text-foreground">{t(`suggests.${suggests}`)}</p> : null}
    </Card>
  );
}

/** Somebody else's address as text with its real host standing out, and a separate link if it is plain https. */
export function PageLink({ url }: { url: string }) {
  const t = useTranslations("maintainer.evidence");
  const link = evidenceLink(url);
  return (
    <div className="mt-xs flex flex-col items-start">
      <p dir="ltr" className="break-all text-start text-xs text-muted">
        {link ? <><span className="font-semibold text-foreground">{link.host}</span>{plainText(link.path, 160)}</> : plainText(url, 200)}
      </p>
      {link ? (
        <a href={link.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="tap-link text-sm font-medium text-primary">
          {t("open")}
        </a>
      ) : null}
    </div>
  );
}

function Finding({ e }: { e: MaintainerEvidence }) {
  const t = useTranslations("maintainer.evidence");
  const when = useWhen();
  const check = known(CHECKS, e.check);
  const verdict = verdictOf(e);
  const [sign, tone] = LOOK[verdict];
  return (
    <li className="flex gap-md py-md text-sm">
      <span aria-hidden className={`w-4 shrink-0 text-center font-bold ${tone}`}>{sign}</span>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          {check ? t(`check.${check}`) : <Code>{e.check}</Code>}: <span className={tone}>{t(`verdict.${verdict}`)}</span>
        </p>
        {/* English whatever the app's language, so left to right. */}
        <p dir="ltr" lang="en" className="mt-xs break-words text-start text-muted">{plainText(e.found)}</p>
        <p className="mt-xs text-xs text-muted">{t("checkedAt", { date: when(e.checkedAt) })}</p>
        {e.url ? <PageLink url={e.url} /> : null}
      </div>
    </li>
  );
}
