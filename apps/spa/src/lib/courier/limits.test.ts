import { afterEach, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import {
  allowanceOf,
  checkNoteLimits,
  exposureOf,
  limitsFor,
  loadPayeeProfile,
  savePayeeProfile,
  TIME_LIMITS,
  USD,
  WALLET_CAP_REFERENCE,
  type PayeeProfile,
} from "./limits";
import type { InboxItem, InboxStatus } from "./store";

const ME = "0x00000000000000000000000000000000000000a1" as Hex;
const OTHER_PAYEE = "0x00000000000000000000000000000000000000a2" as Hex;
const P1 = "0x00000000000000000000000000000000000000b1" as Hex;
const P2 = "0x00000000000000000000000000000000000000b2" as Hex;
const P3 = "0x00000000000000000000000000000000000000b3" as Hex;
const NOW = 1_800_000_000;
const DAY = 86_400;

let n = 0;
function item(from: Hex, usd: number, status: InboxStatus = "pending", opts: Partial<InboxItem> = {}): InboxItem {
  n++;
  return {
    key: `${from}:${n}`,
    note: "",
    from,
    to: ME,
    amount: (BigInt(usd) * USD).toString(),
    validBefore: NOW + 5 * DAY,
    status,
    receivedAt: 0,
    updatedAt: 0,
    ...opts,
  };
}

/** A fresh note as sign.ts makes it: signed now, valid 7 days, backdated 5 min. */
function note(from: Hex, usd: number, o: { signedAgoS?: number; validForS?: number; key?: string } = {}) {
  const signedAt = BigInt(NOW - (o.signedAgoS ?? 0));
  return {
    key: o.key ?? `new:${from}:${usd}`,
    from,
    to: ME,
    amount: BigInt(usd) * USD,
    validAfter: signedAt - BigInt(TIME_LIMITS.signBackdateS),
    validBefore: signedAt + BigInt(o.validForS ?? 7 * DAY),
  };
}

const profile = (p: Partial<PayeeProfile> = {}): PayeeProfile => ({ account: ME, tier: 0, at: 0, ...p });

function check(
  nt: ReturnType<typeof note>,
  inbox: InboxItem[] = [],
  o: { proven?: boolean; profile?: PayeeProfile | null; online?: boolean } = {},
) {
  return checkNoteLimits({
    note: nt,
    payerProven: o.proven ?? true,
    profile: o.profile === undefined ? profile() : o.profile,
    inbox,
    account: ME,
    online: o.online ?? false,
    nowS: NOW,
  });
}

const reason = (c: ReturnType<typeof check>) => (c.ok ? "ok" : c.refusal.reason);

describe("limitsFor: fractions of the $2k wallet cap, by KYC tier", () => {
  it("defaults to tier 0 at the $2k reference: $50 / $100 / $200", () => {
    const l = limitsFor(null);
    expect(l).toEqual({ tier: 0, perNote: 50n * USD, perNoteUnproven: 50n * USD, perPayer: 100n * USD, total: 200n * USD });
  });
  it("tier 1: $200 / $400 / $800, unproven payers still $50 per note", () => {
    const l = limitsFor({ tier: 1 });
    expect([l.perNote, l.perPayer, l.total, l.perNoteUnproven]).toEqual([200n * USD, 400n * USD, 800n * USD, 50n * USD]);
  });
  it("tier 2 (shop): $400 / $600 / $1,000", () => {
    const l = limitsFor({ tier: 2 });
    expect([l.perNote, l.perPayer, l.total]).toEqual([400n * USD, 600n * USD, 1_000n * USD]);
  });
  it("scales DOWN with a lower wallet cap, never up with a raised one", () => {
    expect(limitsFor({ tier: 2, walletCap: 1_000n * USD }).total).toBe(500n * USD);
    expect(limitsFor({ tier: 2, walletCap: 100_000n * USD }).total).toBe(1_000n * USD);
    expect(limitsFor({ tier: 0, walletCap: WALLET_CAP_REFERENCE }).perNote).toBe(50n * USD);
  });
  it("every tier keeps total <= half the wallet cap and perNote <= perPayer <= total", () => {
    for (const tier of [0, 1, 2] as const) {
      const l = limitsFor({ tier });
      expect(l.total <= WALLET_CAP_REFERENCE / 2n).toBe(true);
      expect(l.perNote <= l.perPayer && l.perPayer <= l.total).toBe(true);
    }
  });
});

describe("exposureOf: only unsettled, unexpired notes to this account count", () => {
  it("skips terminal statuses, expired notes and notes for another account", () => {
    const inbox = [
      item(P1, 10),
      item(P1, 20, "doubleSpend"),
      item(P1, 5, "cap"),
      item(P1, 7, "error"),
      item(P1, 3, "relaying"),
      item(P2, 40, "settled"),
      item(P2, 40, "expired"),
      item(P2, 40, "canceled"),
      item(P2, 40, "invalid"),
      item(P2, 40, "pending", { validBefore: NOW - 1 }),
      item(P2, 40, "pending", { to: OTHER_PAYEE }),
    ];
    const e = exposureOf(inbox, ME, NOW);
    expect(e.total).toBe(45n * USD);
    expect(e.byPayer.get(P1)).toBe(45n * USD);
    expect(e.byPayer.has(P2)).toBe(false);
    expect(e.count).toBe(5);
    expect(e.short.has(P1)).toBe(true);
  });
});

describe("checkNoteLimits", () => {
  it("accepts a fresh note within every limit", () => {
    expect(reason(check(note(P1, 50)))).toBe("ok");
  });

  it("per note: refuses $50.000001 at tier 0, accepts it at tier 1", () => {
    const nt = { ...note(P1, 50), amount: 50n * USD + 1n };
    const c = check(nt);
    expect(reason(c)).toBe("perNote");
    expect(!c.ok && c.refusal.reason === "perNote" && c.refusal.limit).toBe(50n * USD);
    expect(reason(check(nt, [], { profile: profile({ tier: 1 }) }))).toBe("ok");
  });

  it("an unproven payer is held to the tier-0 per-note limit at any tier", () => {
    const p = profile({ tier: 2 });
    expect(reason(check(note(P1, 51), [], { proven: false, profile: p }))).toBe("perNoteUnproven");
    expect(reason(check(note(P1, 50), [], { proven: false, profile: p }))).toBe("ok");
    expect(reason(check(note(P1, 51), [], { proven: true, profile: p }))).toBe("ok");
  });

  it("per payer: counts what is already held from the same payer", () => {
    const inbox = [item(P1, 40), item(P1, 40)];
    const c = check(note(P1, 30), inbox);
    expect(reason(c)).toBe("perPayer");
    expect(!c.ok && c.refusal.reason === "perPayer" && c.refusal.left).toBe(20n * USD);
    expect(reason(check(note(P1, 20), inbox))).toBe("ok");
    // Another payer is unaffected by P1's notes.
    expect(reason(check(note(P2, 50), inbox))).toBe("ok");
  });

  it("payer addresses are compared case-insensitively", () => {
    const inbox = [item(P1.toUpperCase().replace("0X", "0x") as Hex, 90)];
    expect(reason(check(note(P1, 20), inbox))).toBe("perPayer");
  });

  it("across payers: the inbox value cap", () => {
    const P4 = "0x00000000000000000000000000000000000000b4" as Hex;
    const inbox = [item(P1, 50), item(P2, 50), item(P3, 50)];
    const c = check(note(P4, 50), [...inbox, item(P3, 1)]);
    expect(reason(c)).toBe("total");
    expect(!c.ok && c.refusal.reason === "total" && c.refusal.left).toBe(49n * USD);
    expect(reason(check(note(P4, 50), inbox))).toBe("ok");
  });

  it("settled and expired notes free the allowance again", () => {
    const inbox = [item(P1, 100, "settled"), item(P2, 100, "pending", { validBefore: NOW - 10 }), item(P3, 100, "canceled")];
    expect(reason(check(note(P1, 50), inbox))).toBe("ok");
  });

  it("re-opening a note that is already held is judged against the others only", () => {
    const held = item(P1, 50, "pending", { key: "dup" });
    expect(reason(check(note(P1, 50, { key: "dup" }), [held, item(P1, 50)]))).toBe("ok");
  });

  it("wallet-cap headroom: a note that could never settle is refused", () => {
    const p = profile({ tier: 2, walletCap: 2_000n * USD, balance: 1_900n * USD });
    const c = check(note(P1, 60), [item(P2, 50)], { profile: p });
    expect(reason(c)).toBe("walletCap");
    expect(!c.ok && c.refusal.reason === "walletCap" && c.refusal.left).toBe(50n * USD);
    expect(reason(check(note(P1, 50), [item(P2, 50)], { profile: p }))).toBe("ok");
  });

  it("a certified sarraf has no wallet-cap headroom clamp, but keeps the money limits", () => {
    const p = profile({ tier: 2, sarraf: true, walletCap: 2_000n * USD, balance: 5_000n * USD });
    expect(reason(check(note(P1, 400), [], { profile: p }))).toBe("ok");
    expect(reason(check(note(P1, 401), [], { profile: p }))).toBe("perNote");
  });

  it("a payer whose earlier note came up short is refused outright", () => {
    expect(reason(check(note(P1, 1), [item(P1, 10, "doubleSpend")]))).toBe("payerShort");
    // ...unless that note has since expired.
    expect(reason(check(note(P1, 1), [item(P1, 10, "doubleSpend", { validBefore: NOW - 1 })]))).toBe("ok");
  });

  describe("time window", () => {
    it("refuses a note signed more than 72 h ago", () => {
      expect(reason(check(note(P1, 10, { signedAgoS: 72 * 3600 + 1 })))).toBe("stale");
      expect(reason(check(note(P1, 10, { signedAgoS: 72 * 3600 })))).toBe("ok");
    });
    it("offline: refuses a note with under 24 h left", () => {
      expect(reason(check(note(P1, 10, { validForS: DAY - 1 })))).toBe("expiresSoon");
      expect(reason(check(note(P1, 10, { validForS: DAY })))).toBe("ok");
    });
    it("online: 15 minutes left is enough, less is not", () => {
      expect(reason(check(note(P1, 10, { validForS: 15 * 60 }), [], { online: true }))).toBe("ok");
      expect(reason(check(note(P1, 10, { validForS: 15 * 60 - 1 }), [], { online: true }))).toBe("expiresSoon");
    });
    it("refuses a note that only becomes valid more than 10 min from now", () => {
      expect(reason(check(note(P1, 10, { signedAgoS: -(TIME_LIMITS.maxNotYetValidS + TIME_LIMITS.signBackdateS + 1) })))).toBe(
        "notYetValid",
      );
    });
    it("time is checked before amounts (a stale note is stale whatever its size)", () => {
      expect(reason(check(note(P1, 10_000, { signedAgoS: 4 * DAY })))).toBe("stale");
    });
  });
});

describe("allowanceOf: what the receive screen shows", () => {
  it("remaining and next-note max", () => {
    const a = allowanceOf({ profile: profile({ tier: 1 }), inbox: [item(P1, 300), item(P2, 450)], account: ME, nowS: NOW });
    expect(a.exposure.total).toBe(750n * USD);
    expect(a.remaining).toBe(50n * USD);
    expect(a.nextNoteMax).toBe(50n * USD);
  });
  it("is capped by the wallet-cap headroom when known", () => {
    const a = allowanceOf({
      profile: profile({ tier: 1, walletCap: 2_000n * USD, balance: 1_950n * USD }),
      inbox: [],
      account: ME,
      nowS: NOW,
    });
    expect(a.headroom).toBe(50n * USD);
    expect(a.remaining).toBe(50n * USD);
  });
  it("is zero when the limit is reached", () => {
    const a = allowanceOf({ profile: null, inbox: [item(P1, 100), item(P2, 100)], account: ME, nowS: NOW });
    expect(a.remaining).toBe(0n);
    expect(a.nextNoteMax).toBe(0n);
  });
  it("ignores a cached profile of another account", () => {
    const a = allowanceOf({ profile: profile({ account: OTHER_PAYEE, tier: 2, walletCap: 2_000n * USD, balance: 2_000n * USD }), inbox: [], account: ME, nowS: NOW });
    expect(a.headroom).toBeUndefined();
  });
});

describe("payee profile cache", () => {
  const store = new Map<string, string>();
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => {
    store.clear();
    delete g.window;
  });
  it("round-trips bigints, and is scoped to the account", () => {
    g.window = {
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    };
    savePayeeProfile(profile({ tier: 2, walletCap: 2_000n * USD, balance: 123n, sarraf: false, at: 5 }));
    expect(loadPayeeProfile(ME)).toEqual(profile({ tier: 2, walletCap: 2_000n * USD, balance: 123n, sarraf: false, at: 5 }));
    expect(loadPayeeProfile(OTHER_PAYEE)).toBeNull();
  });
  it("an unknown tier in storage falls back to tier 0", () => {
    g.window = { localStorage: { getItem: () => JSON.stringify({ account: ME, tier: 7, at: 1 }), setItem: () => {} } };
    expect(loadPayeeProfile(ME)?.tier).toBe(0);
  });
});
