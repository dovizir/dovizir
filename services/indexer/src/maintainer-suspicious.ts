/**
 * Where the watch rules plug in. They live in maintainer-rules.ts, which exports
 * `findSuspicious`, a pure function: the indexed log, the refused judges and the
 * chain's clock in, what looks suspicious NOW out (nothing, once it is over).
 */
import { knownSarrafs, sarrafSupply } from "./derive.js";
import type { JudgeRefusal } from "./maintainer-refusals.js";
import type { IndexedEvent } from "./types.js";

export interface SuspiciousInput {
  /** The whole indexed log. */
  events: IndexedEvent[];
  /** Each sarraf's USDT in the pool now, by lower-case address. */
  backing: ReadonlyMap<string, bigint>;
  /** The last 31 days (maintainer-refusals.ts). */
  refusals: JudgeRefusal[];
  now: number;
}

export interface SuspiciousFinding {
  /** The rule's name: the decision's `ref`. */
  rule: string;
  /** The sarraf or account it is about, or null for the whole network. */
  subject: string | null;
  /** Numbers and short strings: at most 20, of 200 characters. */
  facts: Record<string, string>;
}

export type FindSuspicious = (input: SuspiciousInput) => SuspiciousFinding[];

export const suspiciousInput = (events: IndexedEvent[], refusals: JudgeRefusal[], now: number): SuspiciousInput => ({
  events,
  backing: new Map(knownSarrafs(events).map((s) => [s, sarrafSupply(events, s)])),
  refusals,
  now,
});
