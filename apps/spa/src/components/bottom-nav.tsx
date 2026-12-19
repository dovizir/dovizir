"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

// v1 nav. Market / notes / P2P entries are hidden (routes stay).
const items = [
  { href: "/", key: "navHome", icon: "⌂" },
  { href: "/pay", key: "navPay", icon: "↗", mirror: true },
  { href: "/receive", key: "navReceive", icon: "⇙", mirror: true },
  { href: "/cash-in", key: "navCash", icon: "⇄" },
  { href: "/security", key: "navSecurity", icon: "⛨" },
] as const;

/** Consumer bottom navigation (design system: BottomNavigation). */
export function BottomNav() {
  const t = useTranslations("v1c");
  const pathname = usePathname();

  return (
    <nav className="fixed inset-x-0 bottom-0 border-t border-border bg-background shadow-top">
      <div className="mx-auto flex max-w-[28rem]">
        {items.map((item) => {
          const active = pathname === item.href || (item.href === "/cash-in" && pathname === "/cash-out");
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`flex flex-1 flex-col items-center gap-xs py-md text-xs font-medium transition-colors duration-standard ${
                active ? "text-primary" : "text-muted"
              }`}
            >
              <span aria-hidden className={`inline-block text-lg leading-none ${"mirror" in item ? "rtl:-scale-x-100" : ""}`}>
                {item.icon}
              </span>
              {t(item.key)}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
