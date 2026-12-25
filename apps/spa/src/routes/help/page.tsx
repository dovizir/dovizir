import Link from "next/link";
import { useParams } from "react-router-dom";
import { useTranslations } from "next-intl";
import { HelpBody } from "@/components/help/help-body";
import { articlesFor, helpHref, isArticle, type HelpAudience } from "@/lib/v1help/articles";

/** Help center: a topic list at /help (or /desk/help), one article per /:id. */
export function HelpCenter({ audience }: { audience: HelpAudience }) {
  const t = useTranslations("v1help");
  const { id } = useParams();
  const other: HelpAudience = audience === "desk" ? "customer" : "desk";

  if (id !== undefined) {
    if (!isArticle(audience, id)) {
      return (
        <div className="mx-auto flex max-w-[40rem] flex-col gap-lg">
          <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("center.notFound")}</p>
          <Link href={helpHref(audience)} className="tap-link text-sm font-medium text-primary">
            {t("center.allTopics")}
          </Link>
        </div>
      );
    }
    return (
      <article className="mx-auto flex max-w-[40rem] flex-col gap-lg" data-testid="help-article">
        <Link href={helpHref(audience)} className="tap-link text-sm font-medium text-primary">
          <span aria-hidden className="inline-block rtl:-scale-x-100">←</span> {t("center.allTopics")}
        </Link>
        <h1 className="font-heading text-xl font-bold text-foreground">{t(`${audience}.${id}.title`)}</h1>
        <p className="text-sm text-muted">{t(`${audience}.${id}.summary`)}</p>
        <div className="rounded-lg bg-surface p-lg shadow-card">
          <HelpBody body={t(`${audience}.${id}.body`)} />
        </div>
      </article>
    );
  }

  return (
    <div className="mx-auto flex max-w-[40rem] flex-col gap-lg" data-testid="help-index">
      <div>
        <h1 className="font-heading text-xl font-bold text-foreground">
          {audience === "desk" ? t("center.deskTitle") : t("center.title")}
        </h1>
        <p className="mt-xs text-sm text-muted">
          {audience === "desk" ? t("center.deskSubtitle") : t("center.subtitle")}
        </p>
      </div>
      <ul className="flex flex-col gap-sm">
        {articlesFor(audience).map((a) => (
          <li key={a}>
            <Link
              href={helpHref(audience, a)}
              className="flex items-center justify-between gap-md rounded-lg bg-surface p-lg shadow-card hover:ring-1 hover:ring-primary"
            >
              <span className="min-w-0">
                <span className="block text-base font-semibold text-foreground">{t(`${audience}.${a}.title`)}</span>
                <span className="mt-xs block text-sm text-muted">{t(`${audience}.${a}.summary`)}</span>
              </span>
              <span aria-hidden className="shrink-0 text-muted rtl:-scale-x-100">›</span>
            </Link>
          </li>
        ))}
      </ul>
      <Link href={helpHref(other)} className="tap-link text-sm font-medium text-primary">
        {audience === "desk" ? t("center.customerLink") : t("center.deskLink")}
      </Link>
    </div>
  );
}

export function CustomerHelpPage() {
  return <HelpCenter audience="customer" />;
}

export default function DeskHelpPage() {
  return <HelpCenter audience="desk" />;
}
