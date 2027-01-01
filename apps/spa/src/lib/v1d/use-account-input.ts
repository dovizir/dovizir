"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import { DirectoryError, useResolve } from "@/lib/directory";
import { parseAccountInput } from "./desk-math";

/**
 * "Who is the customer?": @handle, bare handle, ~token, phone, email, pay link
 * or QR payload, resolved by the indexer. A pasted address is accepted only on
 * the desk (`addresses`): members and shops never handle one.
 *
 * The server names the account only for the asker's own customers, newcomers
 * showing a token, and sarrafs; anybody else is `notYours`.
 *
 * state: empty | invalid | resolving | found | notFound | notYours | unavailable
 */
export function useAccountInput(raw: string, { addresses = true }: { addresses?: boolean } = {}) {
  const [settled, setSettled] = useState(raw);
  useEffect(() => {
    const t = setTimeout(() => setSettled(raw), 600); // not one lookup per keystroke
    return () => clearTimeout(t);
  }, [raw]);
  const { address: me } = useAccount();
  const resolve = useResolve();
  const parsed = parseAccountInput(raw);
  const stale = settled !== raw;
  const q = parsed.kind === "handle" ? `@${parsed.handle}` : parsed.kind === "query" ? parsed.q : "";
  const lookup = useQuery({
    queryKey: ["directory-resolve", me, q],
    enabled: !!q && !!me && !stale,
    retry: false,
    staleTime: 30_000,
    queryFn: () => resolve(q),
  });

  const none = { address: undefined, handle: undefined };
  if (parsed.kind === "empty") return { state: "empty" as const, ...none };
  if (parsed.kind === "invalid" || (parsed.kind === "address" && !addresses)) return { state: "invalid" as const, ...none };
  if (parsed.kind === "address") return { state: "found" as const, ...none, address: parsed.address };
  const handle = parsed.kind === "handle" ? parsed.handle : undefined;
  if (!stale && lookup.data && !lookup.data.account) return { state: "notYours" as const, ...none, handle: lookup.data.handle ?? handle };
  if (!stale && lookup.data)
    return {
      state: "found" as const,
      address: lookup.data.account,
      handle: lookup.data.handle ?? handle,
    };
  if (!stale && lookup.isError) {
    const missing = lookup.error instanceof DirectoryError && lookup.error.problem === "notFound";
    return { state: missing ? ("notFound" as const) : ("unavailable" as const), ...none, handle };
  }
  return { state: "resolving" as const, ...none, handle };
}
