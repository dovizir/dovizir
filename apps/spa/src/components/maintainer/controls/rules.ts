/**
 * What the maintainer's screens decide without React or a chain, each rule
 * mirroring a contract (named beside it). Unit-tested in rules.test.ts.
 */
import { isAddress, parseEther, parseUnits } from "viem";

export const DAY = 86_400;
/** ProtocolGuard.PAUSE_MAX and COOLDOWN. */
export const PAUSE_MAX_S = 3 * DAY;
export const PAUSE_COOLDOWN_S = 7 * DAY;
/** SarrafRegistry.SUSPEND_NOTICE: suspensions and withdrawn business approvals. */
export const SUSPEND_NOTICE_S = 7 * DAY;
/** SarrafRegistry.EVALUATE_COOLDOWN and LOW_STREAK_TO_DROP. */
export const EVALUATE_COOLDOWN_S = DAY;
export const LOW_STREAK_TO_DROP = 3;
/** CostTreasury.NOTICE (swap, charity list), VOTING_PERIOD and MAX_OPEN_CLAIMS. */
export const TREASURY_NOTICE_S = 30 * DAY;
export const CLAIM_WAIT_S = 7 * DAY;
export const MAX_OPEN_CLAIMS = 5;
/** ProtocolGuard.FEE_NOTICE. */
export const FEE_NOTICE_S = 30 * DAY;

export const NO_LIMIT = 2n ** 256n - 1n;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

export const isZero = (a: string | undefined): boolean => !a || /^0x0{40}$/.test(a);
export const sameAddress = (a?: string, b?: string): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** A pasted address that can be used: valid (checksum included) and not zero. */
export const usable = (a: string): a is `0x${string}` => isAddress(a) && !isZero(a);

// ------------------------------------------------------------ confirmation

/**
 * One reading of the chain before an action. `facts` is everything the sentence
 * depends on, without the clock: a date that moved by a minute is not a change.
 */
export type Check = { ok: true; facts: string; text: string } | { ok: false; why: string };

/** The second reading, just before the signature, against the one on screen. */
export function recheck(shown: Check, fresh: Check): "send" | "changed" | "blocked" {
  if (!fresh.ok) return "blocked";
  return shown.ok && shown.facts === fresh.facts ? "send" : "changed";
}

export const factsOf = (...parts: unknown[]): string => parts.map((p) => String(p).toLowerCase()).join("|");

/** The word as people type it: case, hamza, Arabic/Persian letter forms, spaces and joiners do not matter. */
const plain = (s: string) =>
  s.normalize("NFKD").replace(/[\p{M}\s\u200c\u200d\u2066-\u2069]/gu, "")
    .replace(/[يىی]/g, "ی").replace(/[كک]/g, "ک").toLowerCase().replace(/ı/g, "i");
export const typedRight = (typed: string, word: string): boolean => plain(word) !== "" && plain(typed) === plain(word);

/** What to type to confirm an address: its last four characters. */
export const lastFour = (a: string): string => a.slice(-4);

// ------------------------------------------------------------------- pause

/** ProtocolGuard.pause(): one at a time, and 7 days after the last one ended. */
export function pauseState(pausedUntil: number, now: number): { paused: boolean; canPause: boolean; nextAt: number } {
  const paused = now < pausedUntil;
  const nextAt = pausedUntil ? pausedUntil + PAUSE_COOLDOWN_S : 0;
  return { paused, canPause: !paused && now >= nextAt, nextAt };
}

// -------------------------------------------------------------- swap provider

export interface SwapState { current: string; pending: string; pendingAt: number }

/** CostTreasury.swap(): an announced provider is in force from its date on. */
export function swapNow(s: SwapState, now: number): { inForce: string; next: { address: string; at: number } | null } {
  if (s.pendingAt !== 0 && now >= s.pendingAt) return { inForce: s.pending, next: null };
  return { inForce: s.current, next: s.pendingAt ? { address: s.pending, at: s.pendingAt } : null };
}

// -------------------------------------------------------------------- input

/** "100.5" -> units; null for anything else (never a silent zero). */
function amount(input: string, decimals: number, parse: (s: string) => bigint): bigint | null {
  const s = input.trim();
  return new RegExp(`^\\d{1,15}(\\.\\d{1,${decimals}})?$`).test(s) ? parse(s) : null;
}
export const usdtInput = (s: string) => amount(s, 6, (v) => parseUnits(v, 6));
export const coinInput = (s: string) => amount(s, 18, parseEther);

// --------------------------------------------------------------- limits

export type LimitChoice = "amount" | "none" | "default";

/**
 * The value to send for a limit. For one account 0 means "back to the default"
 * (ProtocolGuard.setWalletCap / setSarrafCap). As a DEFAULT, 0 would stop every
 * incoming payment with no end, which is what the bounded pause exists to
 * prevent: it is refused here.
 */
export function limitValue(choice: LimitChoice, input: string, forOne: boolean): bigint | null {
  if (choice === "none") return NO_LIMIT;
  if (choice === "default") return forOne ? 0n : null;
  const v = usdtInput(input);
  return v === null || v === 0n ? null : v;
}

// ------------------------------------------------------------------ claims

/** When CostTreasury.fileClaim takes another claim; 0 = now. `filedAt` is oldest first. */
export function nextFilingAt(filedAt: number[], now: number): number {
  if (filedAt.length < MAX_OPEN_CLAIMS) return 0;
  const at = filedAt[filedAt.length - MAX_OPEN_CLAIMS] + CLAIM_WAIT_S;
  return now >= at ? 0 : at;
}

/** What CostTreasury.distribute would give away: above the reserve and what is owed. */
export const excess = (funds: bigint, reserve: bigint, due: bigint): bigint =>
  funds > reserve + due ? funds - reserve - due : 0n;

// ------------------------------------------------------------------ charity

export interface CharityRow { wallet: string; percent: string; name: string }

/** CostTreasury.proposeCharities: at most 20, each above zero, exactly 100% together. */
export function charityArgs(rows: CharityRow[], treasury: string): [`0x${string}`[], number[], string[]] | null {
  if (!rows.length || rows.length > 20) return null;
  const bps = rows.map((r) => (/^\d{1,3}(\.\d{1,2})?$/.test(r.percent.trim()) ? Math.round(Number(r.percent) * 100) : 0));
  if (bps.some((b) => b <= 0) || bps.reduce((a, b) => a + b, 0) !== 10_000) return null;
  if (rows.some((r) => !usable(r.wallet) || sameAddress(r.wallet, treasury) || !r.name.trim())) return null;
  return [rows.map((r) => r.wallet as `0x${string}`), bps, rows.map((r) => r.name.trim())];
}
