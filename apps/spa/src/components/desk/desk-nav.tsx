"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { SHOP_CASH_IN } from "@/lib/cashin/flag";
import { SHOP_ESCROW } from "@/lib/shop/flag";
import { TOMAN } from "@/lib/toman/flag";

const items = [
  { href: "/desk", key: "book" },
  { href: "/desk/rates", key: "rates" },
  { href: "/desk/rfq", key: "rfq" },
  { href: "/desk/orders", key: "orders" },
  { href: "/desk/counter", key: "counter", v1d: true },
  { href: "/desk/members", key: "members", v1d: true },
  { href: "/desk/recovery", key: "recovery", v1d: true },
  { href: "/desk/ledger", key: "ledger", v1d: true },
  // The desk's own ways back in (not the customers' recovery above).
  { href: "/desk/account-recovery", key: "myRecovery", mine: true },
  // v1.1, behind the flag.
  ...(SHOP_CASH_IN ? [{ href: "/desk/shop-cash-in", key: "shopCashIn", cashin: true } as const] : []),
  ...(SHOP_ESCROW ? [{ href: "/desk/shopping", key: "shopping", shopping: true } as const] : []),
  ...(TOMAN
    ? ([
        { href: "/desk/representatives", key: "representatives", toman: true },
        { href: "/desk/names", key: "names", toman: true },
      ] as const)
    : []),
  { href: "/desk/help", key: "help", help: true },
] as const;

/** Sarraf desk section nav (book / rates / RFQ inbox / orders). */
export function DeskNav({ variant = "rail" }: { variant?: "rail" | "strip" } = {}) {
  const t = useTranslations("deskRamp.nav");
  const tv = useTranslations("v1d.nav");
  const th = useTranslations("v1help.center");
  const tc = useTranslations("cashin.desk");
  const tr = useTranslations("recovery");
  const ts = useTranslations("shopping");
  const tt = useTranslations("toman.nav");
  const pathname = usePathname();

  return (
    <nav
      className={
        variant === "strip"
          ? "flex gap-xs overflow-x-auto px-lg pb-sm md:hidden"
          : "mt-xl flex flex-col gap-xs"
      }
    >
      {items.map((item) => {
        const active = pathname === item.href || ("help" in item && pathname.startsWith(`${item.href}/`));
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            ref={active && variant === "strip" ? (el) => el?.scrollIntoView({ block: "nearest", inline: "nearest" }) : undefined}
            className={`inline-flex min-h-[44px] shrink-0 items-center whitespace-nowrap rounded-md px-md text-sm font-medium ${
              active ? "bg-primary/10 text-primary" : "text-muted hover:text-foreground"
            }`}
          >
            {"toman" in item ? tt(item.key as "names") : "shopping" in item ? ts("nav") : "mine" in item ? tr("myRecovery") : "help" in item ? th("helpLink") : "cashin" in item ? tc("nav") : "v1d" in item ? tv(item.key) : t(item.key)}
          </Link>
        );
      })}
    </nav>
  );
}
