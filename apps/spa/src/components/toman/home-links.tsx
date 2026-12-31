"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRepIfSignedIn } from "@/lib/toman/api";

const tile = "rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm";

/** Home: buy hawala with toman, sell it for toman, my name; the representative section only once /toman/rep answers. */
export function TomanHomeLinks() {
  const t = useTranslations("toman.home");
  const rep = useRepIfSignedIn();
  return (
    <div className="grid grid-cols-2 gap-md">
      <Link href="/buy-toman" data-testid="home-buy-toman" className={tile}>
        {t("buy")}
      </Link>
      <Link href="/sell-toman" data-testid="home-sell-toman" className={tile}>
        {t("sell")}
      </Link>
      <Link href="/large-toman" data-testid="home-large-toman" className={`${tile} col-span-2`}>
        {t("large")}
      </Link>
      <Link href="/my-name" data-testid="home-my-name" className={tile}>
        {t("myName")}
      </Link>
      <Link href="/toman-dispute" data-testid="home-disputes" className={tile}>
        {t("disputes")}
      </Link>
      {rep.data ? (
        <Link href="/representative" data-testid="home-representative" className={`${tile} col-span-2`}>
          {t("representative")}
        </Link>
      ) : null}
    </div>
  );
}
