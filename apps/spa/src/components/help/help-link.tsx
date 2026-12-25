import Link from "next/link";
import { useTranslations } from "next-intl";
import { helpHref, type HelpAudience } from "@/lib/v1help/articles";

/** The small round "?" beside a complex screen's title: opens its help article. */
export function HelpLink({ audience, article, className = "" }: { audience: HelpAudience; article: string; className?: string }) {
  const t = useTranslations("v1help");
  const title = t(`${audience}.${article}.title`);
  return (
    <Link
      href={helpHref(audience, article)}
      aria-label={t("center.openArticle", { title })}
      title={title}
      data-testid={`help-link-${article}`}
      className={`relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-sm font-semibold text-primary after:absolute after:-inset-2 after:content-[""] hover:border-primary ${className}`}
    >
      ?
    </Link>
  );
}

/** Header "?" that opens the customer help center. */
export function HelpIndexLink() {
  const t = useTranslations("v1help.center");
  return (
    <Link
      href={helpHref("customer")}
      aria-label={t("title")}
      title={t("title")}
      data-testid="help-index-link"
      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-sm font-semibold text-primary hover:border-primary"
    >
      ?
    </Link>
  );
}

/** A heading row with a trailing "?" help link. */
export function TitleWithHelp({
  children,
  audience,
  article,
}: {
  children: React.ReactNode;
  audience: HelpAudience;
  article: string;
}) {
  return (
    <div className="flex items-center justify-between gap-md">
      {children}
      <HelpLink audience={audience} article={article} />
    </div>
  );
}
