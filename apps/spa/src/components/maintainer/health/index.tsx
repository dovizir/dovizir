import { useTranslations } from "next-intl";
import { Msg } from "@/components/v1d-ui";
import type { OpsPayload } from "@/lib/ops/status";
import { Group, NotYours, useRole, useWhen } from "../controls/shared";
import { Chip, OpsFigures, TONE, WithOps } from "./dashboard";
import { bySeverity, healthLines, needAttention } from "./summary";

/** The same status data, as sentences: the serious ones first. */
function Summary({ d }: { d: OpsPayload }) {
  const t = useTranslations("maintainer.health");
  const when = useWhen();
  const lines = healthLines(d);
  const n = needAttention(lines);
  return (
    <section className="flex flex-col gap-md" data-testid="health-summary">
      <Msg tone={n ? "danger" : "success"}>{n ? t("attention", { n }) : t("good")}</Msg>
      <ul className="flex flex-col gap-sm">
        {bySeverity(lines).map((l) => (
          <li key={l.text} data-level={l.level} className={`flex items-start justify-between gap-md rounded-md border border-border border-s-4 p-md text-sm text-foreground ${TONE[l.level].border}`}>
            <span className="min-w-0 leading-relaxed">{t(`line.${l.text}`, { ...l.values, until: l.values.until ? when(l.values.until) : "" })}</span>
            {l.level === "ok" ? null : <Chip level={l.level} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The plain summary, then every figure. /admin opens the figures at once. */
export function OpsDashboard({ figures = true }: { figures?: boolean }) {
  const t = useTranslations("maintainer.health");
  return (
    <WithOps>
      {(d) => (
        <>
          <Summary d={d} />
          <Group title={t("figures")} open={figures}><OpsFigures d={d} /></Group>
        </>
      )}
    </WithOps>
  );
}

/** The Health tab of the maintainer app (/maintainer/health). */
export function MaintainerHealth() {
  const t = useTranslations("maintainer");
  const role = useRole();
  return (
    <>
      <h2 className="font-heading text-lg font-semibold text-foreground">{t("nav.health")}</h2>
      {role.loading ? null : role.isMaintainer ? <OpsDashboard figures={false} /> : <NotYours />}
    </>
  );
}
