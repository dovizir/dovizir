"use client";

import { useState } from "react";
import { logoUrl } from "@/lib/indexer";
// @ts-expect-error — plain-JS step machine, tested standalone (steps.test.mjs)
import { initialsOf } from "@/lib/onboarding/steps.mjs";

/**
 * A sarraf's visual identity: their logo when the maintainer store has one,
 * otherwise initials derived from the name (Arabic-script safe). Never renders
 * from an address — callers must only pass names the indexer served through
 * the certified gate.
 */
export function SarrafAvatar({
  name,
  logo,
  size = "md",
  onBrand = false,
}: {
  name: string;
  logo?: string;
  size?: "sm" | "md" | "lg";
  onBrand?: boolean;
}) {
  const box =
    size === "sm"
      ? "h-5 w-5 text-[10px]"
      : size === "lg"
        ? "h-16 w-16 text-2xl"
        : "h-12 w-12 text-base";
  // A logo that fails to load falls back to the initials: a broken <img>
  // rendered its alt text (the desk's full name) spilling out of the circle.
  // alt="" — the name is always shown next to the avatar.
  // The indexer stores uploads as /sarraf-logos/<hash>: relative to the
  // INDEXER, not to the app (that path is the SPA fallback page), so resolve it.
  const [broken, setBroken] = useState(false);
  const src = logoUrl(logo);
  if (src && !broken) {
    return (
      <img
        src={src}
        alt=""
        onError={() => setBroken(true)}
        className={`${box} shrink-0 overflow-hidden rounded-full object-cover`}
      />
    );
  }
  const tone = onBrand
    ? "bg-primary-foreground/20 text-primary-foreground"
    : "bg-primary/10 text-primary";
  return (
    <span
      aria-hidden
      className={`${box} flex shrink-0 items-center justify-center rounded-full font-medium ${tone}`}
    >
      {initialsOf(name)}
    </span>
  );
}
