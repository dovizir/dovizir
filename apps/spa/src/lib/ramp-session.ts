/**
 * The ramp read-session bearer token (see useRampSession in lib/ramp-auth.ts).
 * Memory only — never localStorage — so it dies with the tab; lib/ramp.ts
 * attaches it to every request and drops it when the indexer says 401.
 */
let current: { party: string; token: string; exp: number } | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

/** Called after every sign-in and sign-out; returns how to stop. */
export function onRampSession(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}

export function setRampSession(s: { party: string; token: string; exp: number }) {
  current = { ...s, party: s.party.toLowerCase() };
  changed();
}

/** The live session for `party` with at least `marginS` seconds left, or null. */
export function rampSessionFor(party: string | undefined, marginS = 60) {
  if (!current || !party || current.party !== party.toLowerCase()) return null;
  return current.exp - Math.floor(Date.now() / 1000) > marginS ? current : null;
}

export function rampSessionHeaders(): Record<string, string> {
  return current && current.exp > Math.floor(Date.now() / 1000) ? { authorization: `Bearer ${current.token}` } : {};
}

export function clearRampSession() {
  current = null;
  changed();
}
