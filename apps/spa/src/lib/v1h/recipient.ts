/**
 * "Is this who you think it is?" for payments: first-time recipients, and ones
 * that LOOK like somebody already paid (a1i-shop for ali-shop, or an address
 * with the same ends). Handles are [a-z0-9-], so ASCII
 * confusables are the whole set. The addresses stay on this device, unshown.
 */
export interface Paid {
  address: string;
  handle: string; // "" when the recipient had none
}

/** Characters people misread for each other collapse to one. */
export function skeleton(handle: string): string {
  return handle
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/-/g, "")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[1i]/g, "l")
    .replace(/0/g, "o")
    .replace(/5/g, "s")
    .replace(/2/g, "z");
}

const ends = (a: string) => `${a.slice(2, 6)}${a.slice(-4)}`.toLowerCase();

export interface RecipientCheck {
  firstTime: boolean;
  /** A previously paid recipient this one can be mistaken for. */
  lookalike: Paid | null;
  /** This very handle used to belong to another address. */
  handleMoved: Paid | null;
}

export function checkRecipient(to: Paid, paid: Paid[]): RecipientCheck {
  const address = to.address.toLowerCase();
  const others = paid.filter((p) => p.address.toLowerCase() !== address);
  const firstTime = others.length === paid.length;
  const handleMoved = (to.handle && others.find((p) => p.handle === to.handle)) || null;
  // Someone already paid is not flagged again for resembling another one.
  const byName = others.find((p) => to.handle && p.handle && p.handle !== to.handle && skeleton(p.handle) === skeleton(to.handle));
  const lookalike = firstTime ? (byName ?? others.find((p) => ends(p.address) === ends(address)) ?? null) : null;
  return { firstTime, lookalike, handleMoved };
}

const key = (me: string) => `dovizir.paid.${me.toLowerCase()}`;

export function loadPaid(me: string): Paid[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(me)) ?? "[]") as Paid[];
    return Array.isArray(v) ? v.filter((p) => typeof p?.address === "string" && typeof p?.handle === "string") : [];
  } catch {
    return [];
  }
}

/** Keeps one row per (address, handle): a handle that moves must stay detectable. */
export function rememberPaid(me: string, to: Paid): void {
  try {
    const rest = loadPaid(me).filter((p) => p.address.toLowerCase() !== to.address.toLowerCase() || p.handle !== to.handle);
    localStorage.setItem(key(me), JSON.stringify([to, ...rest].slice(0, 500)));
  } catch {
    /* private mode: every recipient just reads as first-time */
  }
}
