"use client";

import { useResolveTarget } from "@/lib/v1c/hooks";
import { parseAccountInput } from "./desk-math";

/**
 * Desk-side "who is the customer?" field: address, @handle, bare handle, pay
 * link or QR payload. Handles resolve through HandleRegistry with the same
 * resolver the pay screen uses (lib/v1c/hooks useResolveTarget).
 *
 * state: empty | invalid | resolving | found | notFound
 */
export function useAccountInput(raw: string) {
  const parsed = parseAccountInput(raw);
  const target = useResolveTarget(
    parsed.kind === "handle" ? `@${parsed.handle}` : parsed.kind === "address" ? parsed.address : "",
  );
  if (parsed.kind === "empty") return { state: "empty" as const, address: undefined, handle: undefined };
  if (parsed.kind === "invalid") return { state: "invalid" as const, address: undefined, handle: undefined };
  const handle = parsed.kind === "handle" ? parsed.handle : undefined;
  if (target.state === "found") return { state: "found" as const, address: target.address as `0x${string}`, handle };
  if (target.state === "notFound") return { state: "notFound" as const, address: undefined, handle };
  return { state: "resolving" as const, address: undefined, handle };
}
