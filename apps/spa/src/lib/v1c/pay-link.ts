/**
 * The ONE payment link / QR format used everywhere:
 *   https://<origin>/pay?to=<@handle | ~token | sarraf slug>&amount=<decimal>&memo=<text>
 * amount and memo are optional. `to` may be bare ("alice") only on input.
 * A link never carries an address (lib/directory.ts classifyRecipient).
 */
export type PayTarget = { to: string; amount: string; memo: string };

export function buildPayLink(p: { to: string; amount?: string; memo?: string }, origin = window.location.origin): string {
  const q = new URLSearchParams({ to: p.to });
  if (p.amount) q.set("amount", p.amount);
  if (p.memo) q.set("memo", p.memo);
  return `${origin}/pay?${q.toString()}`;
}

/** Accepts a full link, a "/pay?..." path, or whatever names a person. */
export function parsePayInput(raw: string): PayTarget {
  const s = raw.trim();
  try {
    if (/^https?:\/\//i.test(s) || s.startsWith("/pay")) {
      const u = new URL(s, window.location.origin);
      return {
        to: u.searchParams.get("to") ?? "",
        amount: u.searchParams.get("amount") ?? "",
        memo: u.searchParams.get("memo") ?? "",
      };
    }
  } catch {
    /* fall through */
  }
  return { to: s, amount: "", memo: "" };
}
