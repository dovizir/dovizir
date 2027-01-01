/**
 * Sponsor check (pure; tested in sponsor-check.test.mjs).
 *
 * Joining a certified sarraf needs no consent on chain: it can addMember any
 * unsponsored address, including a brand-new user's counterfactual account.
 * So the app compares the ON-CHAIN sponsor (MemberRegistry.sarrafOf) with the
 * sarraf whose invite the user actually accepted, and never treats a
 * different one as "your sarraf" (no recovery opt-in, a clear warning).
 *
 *   "pending"  — no sponsor yet (the desk has not approved)
 *   "match"    — sponsor is the invited sarraf
 *   "mismatch" — some OTHER sarraf added this account
 *   "unknown"  — a sponsor exists but there is no invite on this device to
 *                compare with (e.g. a linked second phone): nothing to warn
 */
const ZERO = "0x0000000000000000000000000000000000000000";
const norm = (a) => (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : null);

export function checkSponsor({ sponsor, invited }) {
  const s = norm(sponsor);
  if (!s || s === ZERO) return "pending";
  const i = norm(invited);
  if (!i || i === ZERO) return "unknown";
  return s === i ? "match" : "mismatch";
}

/** Whether the recovery opt-in (setRecoverer) may name `sponsor`. Only on an
 *  exact match: a sarraf that added the account unasked is never chosen. */
export function mayOptInRecovery({ sponsor, invited }) {
  return checkSponsor({ sponsor, invited }) === "match";
}

/** The confirmation phrase must be typed exactly (trimmed, case-insensitive
 *  for scripts that have case). */
export function confirmMatches(typed, word) {
  const a = String(typed ?? "").trim().toLocaleLowerCase();
  const b = String(word ?? "").trim().toLocaleLowerCase();
  return b.length > 0 && a === b;
}
