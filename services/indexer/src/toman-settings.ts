/**
 * Toman settings (maintainer, through the admin console) and the pure money
 * and calendar rules that use them: commission, bank fees, the mid rate,
 * working days and the bank month.
 *
 * Bank limits are settings, not code, because banks change them; the shapes
 * are the splitter's (toman-split.ts), so the same numbers drive the splitter,
 * the balance figures and the stop-receiving rule. Starting values: the
 * design's tables (read 28 December 2026).
 */
import { z } from "zod";
import { DEFAULT_BANK_LIMITS, isHoliday, METHODS, type BankLimits, type Method } from "./toman-split.js";
import type { DB } from "./db.js";

export const USDT = 1_000_000n; // 6dp
const M = 1_000_000n;

/** A method's sender fee: base + per started extra million, or bps of the amount within [min, max]. */
export interface Fee {
  base?: bigint;
  perExtraMillion?: bigint;
  bps?: number;
  min?: bigint;
  max?: bigint;
}

/** Receive ways that are not bank transfers between accounts. */
export type ReceiveMethod = "pos" | "transfer" | "cash";

export interface TomanSettings {
  bankLimits: BankLimits;
  /** Sender's fee per pay method; "pos" is the shop's fee on a کارتخوان payment. */
  fees: Record<Method | "pos", Fee>;
  /** Most a customer can pay by کارتخوان a day, all their cards together (toman). */
  posCustomerDay: bigint;
  deal: {
    /** Largest single toman deal, USDT base units. */
    perDeal: bigint;
    /** All of a customer's toman deals in any 7 days, buy and sell together. */
    perCustomer7d: bigint;
  };
  /** Automatic acceptances per paying account per local day. */
  autoAccept: { card: number; pol: number };
  /** Working days a representative has to settle once the sarraf asks. */
  settleWorkingDays: number;
  /** Receipts (and a deal's shared card) are deleted this many months after the deal ends. */
  receiptMonths: number;
  /** A representative's time to answer a sale request at the shop (an app setting; starts at 5 minutes). */
  repAnswerSeconds: number;
  /** A representative's time to accept a part of a large order before it goes to someone else (an app setting; 30 minutes). */
  partAcceptSeconds: number;
}

export const DEFAULT_TOMAN_SETTINGS: TomanSettings = {
  bankLimits: DEFAULT_BANK_LIMITS,
  fees: {
    card: { base: 1_100n, perExtraMillion: 350n },
    pol: { bps: 2, min: 800n },
    paya: { bps: 1, min: 400n, max: 12_000n },
    satna: { bps: 2, max: 50_000n },
    pos: { bps: 2, min: 240n },
  },
  posCustomerDay: 400n * M,
  deal: { perDeal: 10_000n * USDT, perCustomer7d: 20_000n * USDT },
  autoAccept: { card: 1, pol: 1 },
  settleWorkingDays: 1,
  receiptMonths: 12,
  repAnswerSeconds: 300,
  partAcceptSeconds: 1800,
};

// ---------------------------------------------------------------- money rules

/** The representative's commission on `amount` toman (0.1% = 10 bps), rounded down. */
export function commissionOf(amount: bigint, bps = 10): bigint {
  return (amount * BigInt(bps)) / 10_000n;
}

/** The bank's sender fee for one payment of `amount` toman by `method`. */
export function bankFeeOf(amount: bigint, method: Method | "pos", s: TomanSettings = DEFAULT_TOMAN_SETTINGS): bigint {
  const f = s.fees[method];
  if (!f) return 0n;
  let fee = f.base ?? 0n;
  if (f.perExtraMillion !== undefined && amount > M) fee += ((amount - M + M - 1n) / M) * f.perExtraMillion;
  if (f.bps !== undefined) fee += (amount * BigInt(f.bps)) / 10_000n;
  if (f.min !== undefined && fee < f.min) fee = f.min;
  if (f.max !== undefined && fee > f.max) fee = f.max;
  return fee;
}

/**
 * Halfway between the sarraf's buy and sell rates (toman per USDT), and the
 * USDT (6dp) that clears `toman` at it, rounded UP so the debt is cleared in
 * full: usdt = toman × 2 / (buy + sell).
 */
export function midRate(buy: bigint, sell: bigint): { num: bigint; den: bigint; rate: bigint } {
  if (buy <= 0n || sell <= 0n) throw new Error("rates must be positive");
  return { num: buy + sell, den: 2n, rate: (buy + sell) / 2n };
}

export function usdtForTomanAtMid(toman: bigint, buy: bigint, sell: bigint): bigint {
  const { num, den } = midRate(buy, sell);
  const n = toman * den * USDT;
  return (n + num - 1n) / num;
}

// ---------------------------------------------------------------- calendar

const DAY_S = 86_400;

/** Local day number (days since epoch, local midnight) and minute of day. */
export function localDayOf(t: number, s: TomanSettings): { day: number; minute: number } {
  const shifted = t + s.bankLimits.arrival.utcOffsetMinutes * 60;
  const day = Math.floor(shifted / DAY_S);
  return { day, minute: Math.floor((shifted - day * DAY_S) / 60) };
}

/** Unix seconds of local midnight starting `day`. */
export function localMidnight(day: number, s: TomanSettings): number {
  return day * DAY_S - s.bankLimits.arrival.utcOffsetMinutes * 60;
}

export const isWorkingDay = (day: number, s: TomanSettings) => !isHoliday(day, s.bankLimits.arrival);

/** Start of the first working day after the one `t` falls on: when کارتخوان money arrives. */
export function nextWorkingDayStart(t: number, s: TomanSettings): number {
  let day = localDayOf(t, s).day + 1;
  for (let i = 0; i < 60 && !isWorkingDay(day, s); i++) day++;
  return localMidnight(day, s);
}

/** `n` working days after `t`, at the same local time (holidays skipped). */
export function addWorkingDays(t: number, n: number, s: TomanSettings): number {
  const { day, minute } = localDayOf(t, s);
  const secs = (t + s.bankLimits.arrival.utcOffsetMinutes * 60) % 60;
  let d = day;
  for (let k = 0; k < n; k++) {
    d++;
    for (let i = 0; i < 60 && !isWorkingDay(d, s); i++) d++;
  }
  return localMidnight(d, s) + minute * 60 + secs;
}

const persian = new Intl.DateTimeFormat("en-US-u-ca-persian", { timeZone: "UTC", year: "numeric", month: "numeric" });

/** The bank month `t` falls in (Solar Hijri, local time): "1405-10". */
export function bankMonthOf(t: number, s: TomanSettings): string {
  const local = new Date((t + s.bankLimits.arrival.utcOffsetMinutes * 60) * 1000);
  const p = persian.formatToParts(local);
  const y = p.find((x) => x.type === "year")?.value ?? "0";
  const m = p.find((x) => x.type === "month")?.value ?? "0";
  return `${y}-${m.padStart(2, "0")}`;
}

// ---------------------------------------------------------------- wire form

const toman = z.string().regex(/^\d{1,16}$/, "whole toman, digits only");
const optToman = toman.nullable();
const bps = z.number().int().min(0).max(1_000);
const methodLimit = z
  .object({
    perTransfer: optToman,
    perDay: optToman,
    min: optToman,
    needs: z.enum(["card", "sheba"]),
    maxReceivedPerDay: z.number().int().min(0).max(1_000).nullable(),
  })
  .strict();
const personLimit = z.object({ daily: toman, monthly: toman }).strict();
const minuteOfDay = z.number().int().min(0).max(1439);
const fee = z
  .object({ base: toman.optional(), perExtraMillion: toman.optional(), bps: bps.optional(), min: toman.optional(), max: toman.optional() })
  .strict();
const usd = z.string().regex(/^\d{1,9}$/, "whole USDT, digits only");

export const settingsWire = z
  .object({
    bankLimits: z
      .object({
        methods: z.object({ card: methodLimit, pol: methodLimit, paya: methodLimit, satna: methodLimit }).strict(),
        person: z.object({ personal: personLimit, business: personLimit }).strict(),
        arrival: z
          .object({
            utcOffsetMinutes: z.number().int().min(-720).max(840),
            weeklyHolidays: z.array(z.number().int().min(0).max(6)).max(7),
            holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(400),
            instant: z.array(z.enum(["card", "pol", "paya", "satna"])).max(4),
            payaRounds: z.array(minuteOfDay).max(24),
            payaHolidayRounds: z.array(minuteOfDay).max(24),
            satnaCutoffMinute: minuteOfDay,
            satnaArrivesByMinute: minuteOfDay,
          })
          .strict(),
      })
      .strict(),
    fees: z.object({ card: fee, pol: fee, paya: fee, satna: fee, pos: fee }).strict(),
    posCustomerDay: toman,
    deal: z.object({ perDealUsdt: usd, perCustomer7dUsdt: usd }).strict(),
    autoAccept: z.object({ card: z.number().int().min(0).max(100), pol: z.number().int().min(0).max(100) }).strict(),
    settleWorkingDays: z.number().int().min(1).max(10),
    receiptMonths: z.number().int().min(1).max(120),
    // Added after the first settings were stored: a stored row without it reads as 5 minutes.
    repAnswerSeconds: z.number().int().min(60).max(1800).default(300),
    partAcceptSeconds: z.number().int().min(300).max(7200).default(1800),
  })
  .strict()
  .refine((w) => BigInt(w.deal.perDealUsdt) > 0n && BigInt(w.deal.perDealUsdt) <= BigInt(w.deal.perCustomer7dUsdt), {
    message: "deal limits: 0 < per deal ≤ per customer in 7 days",
  });

export type SettingsWire = z.infer<typeof settingsWire>;

const big = (v: string | null) => (v === null ? null : BigInt(v));
const bigU = (v: string | undefined) => (v === undefined ? undefined : BigInt(v));
const str = (v: bigint | null) => (v === null ? null : v.toString());

export function fromWire(w: SettingsWire): TomanSettings {
  const methods = {} as BankLimits["methods"];
  for (const m of METHODS) {
    const x = w.bankLimits.methods[m];
    methods[m] = { perTransfer: big(x.perTransfer), perDay: big(x.perDay), min: big(x.min), needs: x.needs, maxReceivedPerDay: x.maxReceivedPerDay };
  }
  const fees = {} as TomanSettings["fees"];
  for (const k of [...METHODS, "pos"] as const) {
    const f = w.fees[k];
    fees[k] = {
      ...(f.base !== undefined ? { base: BigInt(f.base) } : {}),
      ...(f.perExtraMillion !== undefined ? { perExtraMillion: BigInt(f.perExtraMillion) } : {}),
      ...(f.bps !== undefined ? { bps: f.bps } : {}),
      ...(f.min !== undefined ? { min: bigU(f.min) } : {}),
      ...(f.max !== undefined ? { max: bigU(f.max) } : {}),
    };
  }
  return {
    bankLimits: {
      methods,
      person: {
        personal: { daily: BigInt(w.bankLimits.person.personal.daily), monthly: BigInt(w.bankLimits.person.personal.monthly) },
        business: { daily: BigInt(w.bankLimits.person.business.daily), monthly: BigInt(w.bankLimits.person.business.monthly) },
      },
      arrival: { ...w.bankLimits.arrival },
    },
    fees,
    posCustomerDay: BigInt(w.posCustomerDay),
    deal: { perDeal: BigInt(w.deal.perDealUsdt) * USDT, perCustomer7d: BigInt(w.deal.perCustomer7dUsdt) * USDT },
    autoAccept: { ...w.autoAccept },
    settleWorkingDays: w.settleWorkingDays,
    receiptMonths: w.receiptMonths,
    repAnswerSeconds: w.repAnswerSeconds,
    partAcceptSeconds: w.partAcceptSeconds,
  };
}

export function toWire(s: TomanSettings): SettingsWire {
  const methods = {} as SettingsWire["bankLimits"]["methods"];
  for (const m of METHODS) {
    const x = s.bankLimits.methods[m];
    methods[m] = { perTransfer: str(x.perTransfer), perDay: str(x.perDay), min: str(x.min), needs: x.needs, maxReceivedPerDay: x.maxReceivedPerDay };
  }
  const fees = {} as SettingsWire["fees"];
  for (const k of [...METHODS, "pos"] as const) {
    const f = s.fees[k];
    fees[k] = {
      ...(f.base !== undefined ? { base: f.base.toString() } : {}),
      ...(f.perExtraMillion !== undefined ? { perExtraMillion: f.perExtraMillion.toString() } : {}),
      ...(f.bps !== undefined ? { bps: f.bps } : {}),
      ...(f.min !== undefined ? { min: f.min.toString() } : {}),
      ...(f.max !== undefined ? { max: f.max.toString() } : {}),
    };
  }
  return {
    bankLimits: {
      methods,
      person: {
        personal: { daily: s.bankLimits.person.personal.daily.toString(), monthly: s.bankLimits.person.personal.monthly.toString() },
        business: { daily: s.bankLimits.person.business.daily.toString(), monthly: s.bankLimits.person.business.monthly.toString() },
      },
      arrival: { ...s.bankLimits.arrival },
    },
    fees,
    posCustomerDay: s.posCustomerDay.toString(),
    deal: { perDealUsdt: (s.deal.perDeal / USDT).toString(), perCustomer7dUsdt: (s.deal.perCustomer7d / USDT).toString() },
    autoAccept: { ...s.autoAccept },
    settleWorkingDays: s.settleWorkingDays,
    receiptMonths: s.receiptMonths,
    repAnswerSeconds: s.repAnswerSeconds,
    partAcceptSeconds: s.partAcceptSeconds,
  };
}

/** Canonical JSON (keys sorted): what the maintainer signs. */
export function canonicalJson(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(",")}]`;
  if (x && typeof x === "object")
    return `{${Object.keys(x as object)
      .sort()
      .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((x as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(x);
}

// ---------------------------------------------------------------- storage

export function initTomanSettingsSchema(db: DB): void {
  db.exec(`CREATE TABLE IF NOT EXISTS toman_settings (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    body       TEXT NOT NULL,
    issued_at  INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
}

/** The stored settings, or the starting values. An unreadable row fails to the starting values. */
export function loadTomanSettings(db: DB): TomanSettings {
  const row = db.prepare("SELECT body FROM toman_settings WHERE id = 1").get() as { body: string } | undefined;
  if (!row) return DEFAULT_TOMAN_SETTINGS;
  try {
    const p = settingsWire.safeParse(JSON.parse(row.body));
    return p.success ? fromWire(p.data) : DEFAULT_TOMAN_SETTINGS;
  } catch {
    return DEFAULT_TOMAN_SETTINGS;
  }
}

export function storedSettingsIssuedAt(db: DB): number {
  const row = db.prepare("SELECT issued_at FROM toman_settings WHERE id = 1").get() as { issued_at: number } | undefined;
  return row?.issued_at ?? 0;
}

/** False if an equal or newer signed update is stored (no replayed rollback). */
export function saveTomanSettings(db: DB, w: SettingsWire, issuedAt: number, now: number): boolean {
  return (
    db
      .prepare(
        `INSERT INTO toman_settings (id, body, issued_at, updated_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET body = excluded.body, issued_at = excluded.issued_at, updated_at = excluded.updated_at
         WHERE excluded.issued_at > toman_settings.issued_at`,
      )
      .run(canonicalJson(w), issuedAt, now).changes === 1
  );
}
