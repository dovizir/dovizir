"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import { DirectoryError, useShopTargetCall } from "@/lib/directory";
import { parseAccountInput } from "@/lib/v1d/desk-math";

/** The shop behind a @handle, phone, email or pay link, and whether it takes orders. */
export function useShopTarget(raw: string) {
  const [settled, setSettled] = useState(raw);
  useEffect(() => {
    const t = setTimeout(() => setSettled(raw), 600); // not one lookup per keystroke
    return () => clearTimeout(t);
  }, [raw]);
  const { address: me } = useAccount();
  const ask = useShopTargetCall();
  const p = parseAccountInput(raw);
  const q = p.kind === "handle" ? `@${p.handle}` : p.kind === "query" ? p.q : "";
  const stale = settled !== raw;
  const r = useQuery({
    queryKey: ["shop-target", me, q],
    enabled: !!q && !!me && !stale,
    retry: false,
    staleTime: 30_000,
    queryFn: () => ask(q),
  });
  return {
    shop: stale ? undefined : r.data,
    notFound: !stale && r.error instanceof DirectoryError && r.error.problem === "notFound",
  };
}
