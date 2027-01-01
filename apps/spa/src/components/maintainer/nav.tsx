import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRoles } from "@/lib/maintainer/api";

const icon = (d: ReactNode) => (
  <svg aria-hidden viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {d}
  </svg>
);

const items = [
  { href: "/maintainer", key: "decisions", icon: icon(<><rect x="4" y="4" width="16" height="16" rx="3" /><path d="m8.5 12 2.5 2.5 4.5-5" /></>) },
  { href: "/maintainer/controls", key: "controls", icon: icon(<><path d="M4 8h9M17 8h3M4 16h3M11 16h9" /><circle cx="15" cy="8" r="2" /><circle cx="9" cy="16" r="2" /></>) },
  { href: "/maintainer/money", key: "money", icon: icon(<><rect x="3" y="6" width="18" height="12" rx="2" /><circle cx="12" cy="12" r="2.5" /></>) },
  { href: "/maintainer/health", key: "health", icon: icon(<path d="M3 12h4l2.5-6 4.5 12 2.5-6H21" />) },
] as const;

/** Bottom bar of the maintainer app. Money and Health are the maintainer's only, so the business approver does not get them. */
export function MaintainerNav() {
  const t = useTranslations("maintainer.nav");
  const pathname = usePathname();
  const { data: roles } = useRoles();
  const shown = roles?.approver && !roles.maintainer ? items.slice(0, 2) : items;
  return (
    <nav aria-label={t("label")} className="fixed inset-x-0 bottom-0 z-10 border-t border-border bg-background pb-[env(safe-area-inset-bottom)] shadow-top">
      <div className="mx-auto flex max-w-[40rem]">
        {shown.map((item) => {
          const active =
            item.href === "/maintainer"
              ? pathname === item.href || pathname.startsWith("/maintainer/decision/")
              : pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`flex min-w-0 flex-1 flex-col items-center gap-xs py-md text-xs font-medium ${active ? "text-primary" : "text-muted"}`}
            >
              {item.icon}
              {t(item.key)}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
