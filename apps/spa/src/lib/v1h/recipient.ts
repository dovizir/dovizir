/**
 * "Is this who you think it is?" for payments: first-time recipients, and ones
 * whose handle LOOKS like somebody already paid (a1i-shop for ali-shop).
 * Handles are [a-z0-9-], so ASCII confusables are the whole set.
 *
 * The phone does not know accounts. It remembers the server's `ref`: the same
 * account always gives this payer the same ref, and it says nothing else.
 */
export interface Paid {
  ref: string; // "" = paid before refs existed: good for look-alikes only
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

export interface RecipientCheck {
  firstTime: boolean;
  /** A previously paid recipient this one can be mistaken for. */
  lookalike: Paid | null;
  /** This very handle used to belong to another account. */
  handleMoved: Paid | null;
}

export function checkRecipient(to: Paid, paid: Paid[]): RecipientCheck {
  const others = paid.filter((p) => p.ref !== to.ref);
  const firstTime = others.length === paid.length;
  const handleMoved = (to.handle && others.find((p) => p.ref && p.handle === to.handle)) || null;
  // Someone already paid is not flagged again for resembling another one.
  const lookalike = firstTime
    ? (others.find((p) => to.handle && p.handle && p.handle !== to.handle && skeleton(p.handle) === skeleton(to.handle)) ?? null)
    : null;
  return { firstTime, lookalike, handleMoved };
}

const key = (me: string) => `dovizir.paid.${me.toLowerCase()}`;

export function loadPaid(me: string): Paid[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(me)) ?? "[]") as Partial<Paid & { address: string }>[];
    if (!Array.isArray(v)) return [];
    const rows = v
      .filter((p) => typeof p?.handle === "string" && (typeof p.ref === "string" || p.handle !== ""))
      .map((p) => ({ ref: p.ref ?? "", handle: p.handle! }));
    // Older versions kept addresses here: take them off this phone.
    if (v.some((p) => p?.address !== undefined)) localStorage.setItem(key(me), JSON.stringify(rows));
    return rows;
  } catch {
    return [];
  }
}

/** Keeps one row per (account, handle): a handle that moves must stay detectable. */
export function rememberPaid(me: string, to: Paid): void {
  try {
    const rest = loadPaid(me).filter((p) => !((p.ref === to.ref || p.ref === "") && p.handle === to.handle));
    localStorage.setItem(key(me), JSON.stringify([to, ...rest].slice(0, 500)));
  } catch {
    /* private mode: every recipient just reads as first-time */
  }
}
