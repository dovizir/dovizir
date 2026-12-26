/**
 * Payee-side offline exposure limits (v1.1).
 *
 * A payee who accepts a note offline cannot see the payer's balance, so every
 * unsettled note is a risk: the payer may spend the money elsewhere, sign it
 * twice, or cancel. This module caps how much unsettled promise one phone
 * accepts. It is device-local and pure: the only inputs are the note, this
 * phone's inbox, and a cached profile of the payee (KYC tier, wallet cap, last
 * seen balance) refreshed whenever the phone is online.
 *
 * Limits (all must hold, see docs/design/courier-mode.md, "Offline exposure
 * limits"):
 *  - per note;
 *  - unsettled notes from ONE payer, summed;
 *  - unsettled notes from ALL payers, summed (the inbox value cap);
 *  - the payee's wallet-cap headroom (a note over it can never settle);
 *  - a time window: a note signed long ago, one that only becomes valid
 *    later, or one about to expire is refused.
 *
 * The money limits are fractions of the ProtocolGuard wallet cap ($2k),
 * scaled by the payee's KYC tier. The base is the payee's own wallet cap
 * when known, but never more than $2k: raising one account's cap does not
 * raise what it risks offline.
 */
import type { Hex } from "viem";
import { NO_WORDS_LIMIT } from "@dovizir/sdk";
import type { InboxItem } from "./store";
import { TERMINAL_INBOX } from "./store";

/** IOU amounts have 6 decimals. */
export const USD = 1_000_000n;

/** The v1 ProtocolGuard default wallet cap, and the ceiling of the base. */
export const WALLET_CAP_REFERENCE = 2_000n * USD;

export type KycTier = 0 | 1 | 2;

/** Basis points of the base (the $2k wallet cap), per KYC tier. */
export const TIER_LIMITS_BPS: Record<KycTier, { perNote: bigint; perPayer: bigint; total: bigint }> = {
  // 0 registration only:  $50 / $100 / $200
  0: { perNote: 250n, perPayer: 500n, total: 1_000n },
  // 1 legal identity:     $200 / $400 / $800
  1: { perNote: 1_000n, perPayer: 2_000n, total: 4_000n },
  // 2 shop:               $400 / $600 / $1,000
  2: { perNote: 2_000n, perPayer: 3_000n, total: 5_000n },
};

/** Time window, in seconds. */
export const TIME_LIMITS = {
  /** A note signed more than this long ago is stale: the payer has had time to spend it elsewhere. */
  maxAgeS: 72 * 3600,
  /** Offline, a note must have at least this long left: the payee needs time to get online. */
  minRemainingOfflineS: 24 * 3600,
  /** Online the app settles at once; the bundler refuses relays within 120 s of expiry. */
  minRemainingOnlineS: 15 * 60,
  /** A note that only becomes valid later than this cannot settle now. */
  maxNotYetValidS: 10 * 60,
  /** sign.ts backdates validAfter by this much, so signedAt = validAfter + this. */
  signBackdateS: 300,
};

/** What this phone knows about its own account, cached while online. */
export interface PayeeProfile {
  account: Hex;
  /** KycRegistry.tierOf; 0 when unknown. */
  tier: KycTier;
  /** ProtocolGuard.walletCapOf(account), 6 dp. */
  walletCap?: bigint;
  /** A certified sarraf is exempt from the wallet cap (not from these limits). */
  sarraf?: boolean;
  /** RecoveryModule.hasRecoveryWords. False = IouToken keeps it under 1,000. */
  hasWords?: boolean;
  /** Raw on-chain balance, summed across tranches, last seen online. */
  balance?: bigint;
  /** When the profile was read (ms). */
  at: number;
}

export interface OfflineLimits {
  tier: KycTier;
  perNote: bigint;
  /** A note whose payer cannot be tied to its key offline: never more than the tier-0 per-note limit. */
  perNoteUnproven: bigint;
  perPayer: bigint;
  total: bigint;
}

const bps = (base: bigint, b: bigint) => (base * b) / 10_000n;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function limitsFor(profile: Pick<PayeeProfile, "tier" | "walletCap"> | null): OfflineLimits {
  const tier: KycTier = profile?.tier ?? 0;
  const cap = profile?.walletCap && profile.walletCap > 0n ? profile.walletCap : WALLET_CAP_REFERENCE;
  const base = min(cap, WALLET_CAP_REFERENCE);
  const t = TIER_LIMITS_BPS[tier] ?? TIER_LIMITS_BPS[0];
  const perNote = bps(base, t.perNote);
  return {
    tier,
    perNote,
    perNoteUnproven: min(perNote, bps(base, TIER_LIMITS_BPS[0].perNote)),
    perPayer: bps(base, t.perPayer),
    total: bps(base, t.total),
  };
}

/** Counts against the limits: received, not settled or dead, and not yet expired. */
export function isUnsettled(i: InboxItem, nowS: number): boolean {
  return !TERMINAL_INBOX.includes(i.status) && i.validBefore > nowS;
}

export interface Exposure {
  total: bigint;
  byPayer: Map<string, bigint>;
  /** Payers with a note whose balance came up short: their new notes are refused. */
  short: Set<string>;
  count: number;
}

export function exposureOf(inbox: InboxItem[], account: Hex | undefined, nowS: number, exceptKey?: string): Exposure {
  const e: Exposure = { total: 0n, byPayer: new Map(), short: new Set(), count: 0 };
  if (!account) return e;
  for (const i of inbox) {
    if (i.to.toLowerCase() !== account.toLowerCase() || i.key === exceptKey) continue;
    const from = i.from.toLowerCase();
    if (i.status === "doubleSpend" && i.validBefore > nowS) e.short.add(from);
    if (!isUnsettled(i, nowS)) continue;
    const a = BigInt(i.amount);
    e.total += a;
    e.byPayer.set(from, (e.byPayer.get(from) ?? 0n) + a);
    e.count++;
  }
  return e;
}

export interface Allowance {
  limits: OfflineLimits;
  exposure: Exposure;
  /** Room left under the inbox value cap (and the wallet-cap headroom, when known). */
  remaining: bigint;
  /** The largest note this phone would accept now from a payer with nothing pending. */
  nextNoteMax: bigint;
  /** Wallet-cap headroom after unsettled notes, when known (undefined for a sarraf or no profile). */
  headroom?: bigint;
  /** The headroom is the no-recovery-words limit, not the wallet cap. */
  wordsBound?: boolean;
}

export function allowanceOf(p: {
  profile: PayeeProfile | null;
  inbox: InboxItem[];
  account: Hex | undefined;
  nowS: number;
  exceptKey?: string;
}): Allowance {
  const limits = limitsFor(p.profile);
  const exposure = exposureOf(p.inbox, p.account, p.nowS, p.exceptKey);
  let remaining = limits.total > exposure.total ? limits.total - exposure.total : 0n;
  let headroom: bigint | undefined;
  const prof = p.profile && p.account && p.profile.account.toLowerCase() === p.account.toLowerCase() ? p.profile : null;
  let wordsBound = false;
  if (prof && prof.balance !== undefined) {
    // A certified sarraf is exempt from the wallet cap, not from the words.
    let cap = prof.sarraf ? undefined : prof.walletCap;
    if (prof.hasWords === false && (cap === undefined || cap > NO_WORDS_LIMIT - 1n)) {
      cap = NO_WORDS_LIMIT - 1n; // strictly under
      wordsBound = true;
    }
    if (cap !== undefined) {
      const used = prof.balance + exposure.total;
      headroom = cap > used ? cap - used : 0n;
      remaining = min(remaining, headroom);
    }
  }
  return { limits, exposure, remaining, nextNoteMax: min(limits.perNote, remaining), headroom, wordsBound };
}

export type Refusal =
  | { reason: "perNote"; limit: bigint }
  | { reason: "perNoteUnproven"; limit: bigint }
  | { reason: "perPayer"; limit: bigint; left: bigint }
  | { reason: "total"; limit: bigint; left: bigint }
  | { reason: "walletCap"; left: bigint }
  | { reason: "words"; left: bigint }
  | { reason: "payerShort" }
  | { reason: "stale"; maxAgeS: number }
  | { reason: "notYetValid" }
  | { reason: "expiresSoon"; minRemainingS: number };

export type LimitCheck = { ok: true; allowance: Allowance } | { ok: false; refusal: Refusal; allowance: Allowance };

/**
 * May this phone accept `note` now? Re-opening a note already in the inbox is
 * checked against the other notes only (it is already counted).
 */
export function checkNoteLimits(p: {
  note: { key: string; from: Hex; to: Hex; amount: bigint; validAfter: bigint; validBefore: bigint };
  payerProven: boolean;
  profile: PayeeProfile | null;
  inbox: InboxItem[];
  account: Hex | undefined;
  online: boolean;
  nowS: number;
}): LimitCheck {
  const allowance = allowanceOf({ profile: p.profile, inbox: p.inbox, account: p.account, nowS: p.nowS, exceptKey: p.note.key });
  const { limits, exposure } = allowance;
  const refuse = (refusal: Refusal): LimitCheck => ({ ok: false, refusal, allowance });
  const n = p.note;
  const now = BigInt(Math.floor(p.nowS));

  // Time window first: it does not depend on any amount.
  if (n.validAfter > now + BigInt(TIME_LIMITS.maxNotYetValidS)) return refuse({ reason: "notYetValid" });
  const signedAt = n.validAfter + BigInt(TIME_LIMITS.signBackdateS);
  if (now - signedAt > BigInt(TIME_LIMITS.maxAgeS)) return refuse({ reason: "stale", maxAgeS: TIME_LIMITS.maxAgeS });
  const minRemainingS = p.online ? TIME_LIMITS.minRemainingOnlineS : TIME_LIMITS.minRemainingOfflineS;
  if (n.validBefore - now < BigInt(minRemainingS)) return refuse({ reason: "expiresSoon", minRemainingS });

  const from = n.from.toLowerCase();
  if (exposure.short.has(from)) return refuse({ reason: "payerShort" });
  if (!p.payerProven && n.amount > limits.perNoteUnproven) return refuse({ reason: "perNoteUnproven", limit: limits.perNoteUnproven });
  if (n.amount > limits.perNote) return refuse({ reason: "perNote", limit: limits.perNote });
  const payerUsed = exposure.byPayer.get(from) ?? 0n;
  if (payerUsed + n.amount > limits.perPayer) {
    return refuse({ reason: "perPayer", limit: limits.perPayer, left: limits.perPayer > payerUsed ? limits.perPayer - payerUsed : 0n });
  }
  if (exposure.total + n.amount > limits.total) {
    return refuse({ reason: "total", limit: limits.total, left: limits.total > exposure.total ? limits.total - exposure.total : 0n });
  }
  if (allowance.headroom !== undefined && n.amount > allowance.headroom) return refuse({ reason: allowance.wordsBound ? "words" : "walletCap", left: allowance.headroom });
  return { ok: true, allowance };
}

// ------------------------------------------------------------ profile cache

const PROFILE = "dovizir.courier.payee";

export function savePayeeProfile(p: PayeeProfile) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(
    PROFILE,
    JSON.stringify({
      ...p,
      walletCap: p.walletCap?.toString(),
      balance: p.balance?.toString(),
    }),
  );
}

export function loadPayeeProfile(account: Hex | undefined): PayeeProfile | null {
  if (typeof window === "undefined" || !account) return null;
  try {
    const raw = JSON.parse(window.localStorage.getItem(PROFILE) ?? "null") as
      | (Omit<PayeeProfile, "walletCap" | "balance"> & { walletCap?: string; balance?: string })
      | null;
    if (!raw || raw.account.toLowerCase() !== account.toLowerCase()) return null;
    const tier = ([0, 1, 2] as const).includes(raw.tier as KycTier) ? (raw.tier as KycTier) : 0;
    return {
      account: raw.account,
      tier,
      sarraf: !!raw.sarraf,
      hasWords: raw.hasWords,
      walletCap: raw.walletCap ? BigInt(raw.walletCap) : undefined,
      balance: raw.balance ? BigInt(raw.balance) : undefined,
      at: Number(raw.at) || 0,
    };
  } catch {
    return null;
  }
}
