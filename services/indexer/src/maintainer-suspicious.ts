/**
 * Where the watch rules plug in. They live in maintainer-rules.ts, which exports
 * `findSuspicious`, a pure function: the indexed log, the refused judges and the
 * chain's clock in, what looks suspicious NOW out (nothing, once it is over).
 */
import { sarrafSupply } from "./derive.js";
import type { JudgeRefusal } from "./maintainer-refusals.js";
import { sarrafLogs } from "./sarraf-logs.js";
import type { IndexedEvent } from "./types.js";

export interface SuspiciousInput {
  /** The indexed log without hawala transfers, and gas events of the last 8 days only (maintainer.ts). */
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

export function suspiciousInput(events: IndexedEvent[], refusals: JudgeRefusal[], now: number): SuspiciousInput {
  const logs = sarrafLogs(events);
  return { events, backing: new Map(logs.known.map((s) => [s, sarrafSupply(logs.of(s).pool, s)])), refusals, now };
}
