/**
 * Toman large-payment splitter (toman representatives, flows 3 and 4).
 *
 * Pure: no I/O, no clock, no hard-coded bank limits. The caller passes the
 * amount, the direction, the promised finish time, `now`, the candidates
 * (the sarraf's own account counts as a branch; branches; shops) with their
 * registered bank accounts and today's/this month's usage, and the bank-limit
 * settings. The result is a list of parts (one bank transfer each) and the
 * shortfall, so the sarraf sees what is missing before giving a firm price.
 *
 * Rules:
 *  - count only ready-to-pay toman (customer sells) / receive room (customer buys);
 *  - fewest parts: greedy, always the largest part any channel can still carry;
 *  - branches (and the sarraf) before shops: shops are used only for what
 *    branches cannot carry;
 *  - every part within every limit: per transfer, per day per method per
 *    sending account, the sender's per-person-per-bank daily and monthly limit
 *    (accounts at one bank share it, different banks add up), and five پل a day
 *    into one receiving account;
 *  - methods that would arrive after the promised finish time are left out.
 *
 * Greedy largest-first is a heuristic for "fewest parts" (the exact minimum is
 * a bin-covering problem); with shared per-bank pools it is optimal or one part
 * off in practice. `planViolations` checks any plan (also one the sarraf edited)
 * against the same limits.
 */

export type Method = "card" | "pol" | "paya" | "satna";
export const METHODS: readonly Method[] = ["card", "pol", "paya", "satna"];
export type AccountKind = "personal" | "business";
export type Role = "sarraf" | "branch" | "shop";
/** customerSells: representatives pay the customer's شبا. customerBuys: the customer pays into representatives' accounts. */
export type Direction = "customerSells" | "customerBuys";

export interface AccountUsage {
  /** Toman sent from this account today, all methods. */
  sentToday?: bigint;
  /** Toman sent from this account this month, all methods. */
  sentThisMonth?: bigint;
  /** Toman sent today, per method (counts toward the per-day-per-method limit). */
  sentTodayBy?: Partial<Record<Method, bigint>>;
  /** Transfers received into this account today, per method (five پل a day by default). */
  receivedTodayBy?: Partial<Record<Method, number>>;
}

export interface BankAccount {
  id: string;
  bank: string;
  kind: AccountKind;
  /** کارتخوان pays into it, or customers transfer to it. */
  receives: boolean;
  /** The owner sends toman from it. */
  pays: boolean;
  /** Has a 16-digit card (needed for کارت به کارت). Default true. */
  hasCard?: boolean;
  /** Its شبا is known, to be paid into by پل, پایا, ساتنا. Default true. */
  hasSheba?: boolean;
  usage?: AccountUsage;
}

export interface MethodLimit {
  /** Largest single transfer; null = none. */
  perTransfer: bigint | null;
  /** Largest total per sending account per day for this method; null = none. */
  perDay: bigint | null;
  /** Smallest single transfer; null = none. */
  min: bigint | null;
  /** What the receiver must give. */
  needs: "card" | "sheba";
  /** Most transfers of this method one account may receive per day; null = none. */
  maxReceivedPerDay: number | null;
}

export interface PersonLimit {
  daily: bigint;
  monthly: bigint;
}

export interface ArrivalSettings {
  /** Local time offset from UTC, minutes (Tehran: +210). */
  utcOffsetMinutes: number;
  /** Local weekdays that are holidays (0 = Sunday … 5 = Friday). */
  weeklyHolidays: number[];
  /** Extra local holidays, "YYYY-MM-DD". */
  holidays: string[];
  /** Methods that arrive in seconds, any time. */
  instant: Method[];
  /** پایا rounds on a working day, local minutes of day. */
  payaRounds: number[];
  /** پایا rounds on a holiday. */
  payaHolidayRounds: number[];
  /** ساتنا sent before this local minute of a working day arrives the same day. */
  satnaCutoffMinute: number;
  /** Local minute by which a same-day ساتنا is counted as arrived. */
  satnaArrivesByMinute: number;
}

export interface BankLimits {
  methods: Record<Method, MethodLimit>;
  /** Per person, per bank, by account kind (sending, by app). */
  person: Record<AccountKind, PersonLimit>;
  arrival: ArrivalSettings;
}

/** A representative may lower (never raise) their own limits. */
export interface LimitOverrides {
  methods?: Partial<Record<Method, { perTransfer?: bigint; perDay?: bigint }>>;
  person?: Partial<Record<AccountKind, Partial<PersonLimit>>>;
}

export interface Candidate {
  id: string;
  role: Role;
  accounts: BankAccount[];
  /** آمادهٔ پرداخت: what may be paid out (customer sells). */
  readyToPay: bigint;
  /** نزد نماینده: everything held for the sarraf (customer buys: receive room). */
  held?: bigint;
  /** The sarraf's ceiling for this representative; null/undefined = none (the sarraf's own account). */
  ceiling?: bigint | null;
  limits?: LimitOverrides;
  /** The ways this candidate may pay or be paid (the sarraf's choice); undefined = every method. */
  methods?: Method[];
  /**
   * Ready to pay without today's sending cap (customer sells, plans over several
   * days): what later days may still pay out. undefined = readyToPay.
   */
  readyAllDays?: bigint;
}

export interface SellCustomer {
  /** The customer also gave a card number, so کارت به کارت is possible. */
  hasCard?: boolean;
  /** پل transfers already received today into the customer's شبا. */
  polReceivedToday?: number;
}

export interface BuyCustomer {
  /** The customer's own accounts, in their checked name, with usage. */
  accounts: BankAccount[];
}

export interface SplitInput {
  amount: bigint;
  direction: Direction;
  /** Epoch ms. */
  now: number;
  /** Epoch ms: the sarraf's promised finish time. */
  promisedBy: number;
  candidates: Candidate[];
  limits: BankLimits;
  /** customerSells: the customer's شبا (and card). customerBuys: the customer's paying accounts. */
  customer: SellCustomer | BuyCustomer;
}

export const CUSTOMER = "customer";
export const CUSTOMER_SHEBA = "sheba";

export interface AccountRef {
  owner: string;
  accountId: string;
}

export interface Part {
  id: string;
  /** The representative (or sarraf) who pays or receives this part. */
  candidateId: string;
  role: Role;
  method: Method;
  amount: bigint;
  from: AccountRef;
  to: AccountRef;
  /** Epoch ms. */
  arrivesAt: number;
}

export interface SplitResult {
  parts: Part[];
  /** Sum of parts. */
  total: bigint;
  /** amount − total; > 0 means the sarraf must not give a firm price yet. */
  shortfall: bigint;
  /** Methods left out because they would arrive after the promised finish time. */
  lateMethods: Method[];
}

/* -------------------------------------------------------------------------- */
/* Defaults (from the design's bank-limit table, read 28 Dec 2026).           */
/* Used by tests and seed data only; production reads maintainer settings.    */
/* -------------------------------------------------------------------------- */

const M = 1_000_000n;
export const DEFAULT_BANK_LIMITS: BankLimits = {
  methods: {
    card: { perTransfer: null, perDay: 15n * M, min: null, needs: "card", maxReceivedPerDay: null },
    pol: { perTransfer: null, perDay: 200n * M, min: null, needs: "sheba", maxReceivedPerDay: 5 },
    paya: { perTransfer: 300n * M, perDay: null, min: 1_000n, needs: "sheba", maxReceivedPerDay: null },
    satna: { perTransfer: null, perDay: null, min: 200n * M, needs: "sheba", maxReceivedPerDay: null },
  },
  person: {
    personal: { daily: 300n * M, monthly: 1_500n * M },
    business: { daily: 1_000n * M, monthly: 6_000n * M },
  },
  arrival: {
    utcOffsetMinutes: 210,
    weeklyHolidays: [5],
    holidays: [],
    instant: ["card", "pol"],
    // Four rounds a day, once on holidays (common CBI cycle times; confirm with a bank).
    payaRounds: [3 * 60 + 45, 10 * 60 + 45, 13 * 60 + 45, 18 * 60 + 45],
    payaHolidayRounds: [13 * 60 + 45],
    satnaCutoffMinute: 13 * 60,
    satnaArrivesByMinute: 17 * 60,
  },
};

/* -------------------------------------------------------------------------- */
/* Time                                                                       */
/* -------------------------------------------------------------------------- */

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

function localDay(t: number, a: ArrivalSettings): { day: number; minute: number } {
  const shifted = t + a.utcOffsetMinutes * MIN_MS;
  const day = Math.floor(shifted / DAY_MS);
  return { day, minute: Math.floor((shifted - day * DAY_MS) / MIN_MS) };
}

function atLocal(day: number, minute: number, a: ArrivalSettings): number {
  return day * DAY_MS + minute * MIN_MS - a.utcOffsetMinutes * MIN_MS;
}

export function isHoliday(day: number, a: ArrivalSettings): boolean {
  const d = new Date(day * DAY_MS);
  return a.weeklyHolidays.includes(d.getUTCDay()) || a.holidays.includes(d.toISOString().slice(0, 10));
}

/** When a transfer of `method` sent at `now` arrives (epoch ms), or null if not within 30 days. */
export function arrivalTime(method: Method, now: number, a: ArrivalSettings): number | null {
  if (a.instant.includes(method)) return now;
  const today = localDay(now, a);
  for (let day = today.day; day <= today.day + 30; day++) {
    const holiday = isHoliday(day, a);
    if (method === "paya") {
      const rounds = [...(holiday ? a.payaHolidayRounds : a.payaRounds)].sort((x, y) => x - y);
      for (const r of rounds) {
        const t = atLocal(day, r, a);
        if (t >= now) return t;
      }
    } else if (method === "satna") {
      if (holiday) continue;
      if (day === today.day && today.minute >= a.satnaCutoffMinute) continue;
      return Math.max(now, atLocal(day, a.satnaArrivesByMinute, a));
    } else {
      return null; // a non-instant card/pol: unknown schedule
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Ledger: what each account, bank pool and candidate has used                */
/* -------------------------------------------------------------------------- */

const min2 = (a: bigint, b: bigint) => (a < b ? a : b);
const minOpt = (a: bigint | null, b: bigint | undefined): bigint | null =>
  b === undefined ? a : a === null ? b : min2(a, b);

interface Owner {
  id: string;
  accounts: BankAccount[];
  overrides?: LimitOverrides;
}

const accKey = (owner: string, accountId: string) => `${owner}\u0000${accountId}`;
const poolKey = (owner: string, acc: BankAccount) => `${owner}\u0000${acc.bank}\u0000${acc.kind}`;

class Ledger {
  readonly sentBy = new Map<string, bigint>(); // accKey|method → today
  readonly poolDay = new Map<string, bigint>();
  readonly poolMonth = new Map<string, bigint>();
  readonly recvCount = new Map<string, number>(); // accKey|method → transfers received today
  readonly used = new Map<string, bigint>(); // candidate → toman in parts
  readonly accounts = new Map<string, { owner: Owner; acc: BankAccount }>();

  constructor(owners: Owner[]) {
    for (const o of owners) {
      for (const acc of o.accounts) {
        const k = accKey(o.id, acc.id);
        if (this.accounts.has(k)) throw new Error(`duplicate account ${o.id}/${acc.id}`);
        this.accounts.set(k, { owner: o, acc });
        const u = acc.usage ?? {};
        for (const m of METHODS) this.sentBy.set(`${k}|${m}`, u.sentTodayBy?.[m] ?? 0n);
        const p = poolKey(o.id, acc);
        this.poolDay.set(p, (this.poolDay.get(p) ?? 0n) + (u.sentToday ?? 0n));
        this.poolMonth.set(p, (this.poolMonth.get(p) ?? 0n) + (u.sentThisMonth ?? 0n));
        for (const m of METHODS) this.recvCount.set(`${k}|${m}`, u.receivedTodayBy?.[m] ?? 0);
      }
    }
  }

  apply(part: Part): void {
    const k = accKey(part.from.owner, part.from.accountId);
    const s = this.accounts.get(k);
    if (!s) throw new Error(`unknown sending account ${part.from.owner}/${part.from.accountId}`);
    this.sentBy.set(`${k}|${part.method}`, (this.sentBy.get(`${k}|${part.method}`) ?? 0n) + part.amount);
    const p = poolKey(s.owner.id, s.acc);
    this.poolDay.set(p, (this.poolDay.get(p) ?? 0n) + part.amount);
    this.poolMonth.set(p, (this.poolMonth.get(p) ?? 0n) + part.amount);
    const r = `${accKey(part.to.owner, part.to.accountId)}|${part.method}`;
    this.recvCount.set(r, (this.recvCount.get(r) ?? 0) + 1);
    this.used.set(part.candidateId, (this.used.get(part.candidateId) ?? 0n) + part.amount);
  }
}

/* -------------------------------------------------------------------------- */
/* Limits per channel                                                         */
/* -------------------------------------------------------------------------- */

function personLimit(limits: BankLimits, o: Owner, kind: AccountKind): PersonLimit {
  const base = limits.person[kind];
  const ov = o.overrides?.person?.[kind];
  return {
    daily: ov?.daily !== undefined ? min2(base.daily, ov.daily) : base.daily,
    monthly: ov?.monthly !== undefined ? min2(base.monthly, ov.monthly) : base.monthly,
  };
}

function methodLimit(limits: BankLimits, o: Owner, m: Method): MethodLimit {
  const base = limits.methods[m];
  const ov = o.overrides?.methods?.[m];
  return { ...base, perTransfer: minOpt(base.perTransfer, ov?.perTransfer), perDay: minOpt(base.perDay, ov?.perDay) };
}

/** What the sender's bank pool can still send today (min of day and month left). */
function poolRoom(ledger: Ledger, limits: BankLimits, o: Owner, acc: BankAccount): bigint {
  const pl = personLimit(limits, o, acc.kind);
  const p = poolKey(o.id, acc);
  const day = pl.daily - (ledger.poolDay.get(p) ?? 0n);
  const month = pl.monthly - (ledger.poolMonth.get(p) ?? 0n);
  const r = min2(day, month);
  return r > 0n ? r : 0n;
}

/**
 * What a representative's paying accounts can send: `todayLeft` = still today
 * (each bank pool's day and month remainders, smaller one counts), `dayCap` =
 * one day's limit (or the smaller month remainder). Accounts at one bank of
 * one kind share the person's limit; different banks add up.
 */
export function sendRoom(c: Pick<Candidate, "id" | "accounts" | "limits">, limits: BankLimits): { todayLeft: bigint; dayCap: bigint } {
  const o: Owner = { id: c.id, accounts: c.accounts, overrides: c.limits };
  const ledger = new Ledger([o]);
  const seen = new Set<string>();
  let dayCap = 0n;
  let todayLeft = 0n;
  for (const acc of c.accounts) {
    if (!acc.pays) continue;
    const p = poolKey(c.id, acc);
    if (seen.has(p)) continue;
    seen.add(p);
    const pl = personLimit(limits, o, acc.kind);
    const monthLeft = pl.monthly - (ledger.poolMonth.get(p) ?? 0n);
    dayCap += monthLeft > 0n ? min2(pl.daily, monthLeft) : 0n;
    todayLeft += poolRoom(ledger, limits, o, acc);
  }
  return { todayLeft, dayCap };
}

/**
 * Receive room for a representative (customer buys): no new toman once their
 * paying accounts have reached today's limit, or they hold as much as those
 * accounts can send in one day (a smaller month remainder counts), or the
 * sarraf's ceiling is reached.
 */
export function receiveRoom(c: Candidate, limits: BankLimits): bigint {
  const { todayLeft, dayCap } = sendRoom(c, limits);
  if (todayLeft <= 0n) return 0n;
  const held = c.held ?? 0n;
  let room = dayCap - held;
  if (c.ceiling !== undefined && c.ceiling !== null) room = min2(room, c.ceiling - held);
  return room > 0n ? room : 0n;
}

interface Channel {
  cand: Candidate;
  order: number;
  method: Method;
  from: AccountRef;
  fromOwner: Owner;
  fromAcc: BankAccount;
  to: AccountRef;
  /** Ledger key of the receiving account. */
  toKey: string;
  arrivesAt: number;
}

interface Ctx {
  input: SplitInput;
  ledger: Ledger;
  /** Candidate capacity before any part: ready to pay or receive room. */
  capacity: Map<string, bigint>;
  customerOwner: Owner;
  sellCustomer: SellCustomer | null;
}

/** The largest part this channel can carry now, capped at `remaining`; 0n if none fits. */
function channelCap(ctx: Ctx, ch: Channel, remaining: bigint): bigint {
  const { ledger, input } = ctx;
  const ml = methodLimit(input.limits, ch.fromOwner, ch.method);
  let cap = remaining;
  cap = min2(cap, (ctx.capacity.get(ch.cand.id) ?? 0n) - (ledger.used.get(ch.cand.id) ?? 0n));
  if (ml.perTransfer !== null) cap = min2(cap, ml.perTransfer);
  if (ml.perDay !== null)
    cap = min2(cap, ml.perDay - (ledger.sentBy.get(`${accKey(ch.from.owner, ch.from.accountId)}|${ch.method}`) ?? 0n));
  cap = min2(cap, poolRoom(ledger, input.limits, ch.fromOwner, ch.fromAcc));
  if (ml.maxReceivedPerDay !== null && (ledger.recvCount.get(`${ch.toKey}|${ch.method}`) ?? 0) >= ml.maxReceivedPerDay)
    return 0n;
  if (cap <= 0n) return 0n;
  if (ml.min !== null && cap < ml.min) return 0n;
  return cap;
}

const tierOf = (r: Role) => (r === "shop" ? 1 : 0);

function buildContext(input: SplitInput, excluded: ReadonlySet<string>): { ctx: Ctx; channels: Channel[]; late: Method[] } {
  if (input.amount < 0n) throw new Error("amount must not be negative");
  const ids = new Set<string>();
  for (const c of input.candidates) {
    if (c.id === CUSTOMER) throw new Error(`candidate id "${CUSTOMER}" is reserved`);
    if (ids.has(c.id)) throw new Error(`duplicate candidate ${c.id}`);
    ids.add(c.id);
  }
  const sells = input.direction === "customerSells";
  const sellCustomer = sells ? (input.customer as SellCustomer) : null;
  const customerOwner: Owner = sells
    ? {
        id: CUSTOMER,
        accounts: [
          {
            id: CUSTOMER_SHEBA,
            bank: "customer",
            kind: "personal",
            receives: true,
            pays: false,
            hasCard: sellCustomer?.hasCard ?? false,
            usage: { receivedTodayBy: { pol: sellCustomer?.polReceivedToday ?? 0 } },
          },
        ],
      }
    : { id: CUSTOMER, accounts: (input.customer as BuyCustomer).accounts ?? [] };
  const owners: Owner[] = [
    customerOwner,
    ...input.candidates.map((c) => ({ id: c.id, accounts: c.accounts, overrides: c.limits })),
  ];
  const ledger = new Ledger(owners);
  const ownerOf = new Map(owners.map((o) => [o.id, o]));

  const late: Method[] = [];
  const arrives = new Map<Method, number>();
  for (const m of METHODS) {
    const t = arrivalTime(m, input.now, input.limits.arrival);
    if (t === null || t > input.promisedBy) late.push(m);
    else arrives.set(m, t);
  }

  const capacity = new Map<string, bigint>();
  const channels: Channel[] = [];
  input.candidates.forEach((cand, order) => {
    capacity.set(cand.id, sells ? (cand.readyToPay > 0n ? cand.readyToPay : 0n) : receiveRoom(cand, input.limits));
    if (excluded.has(cand.id)) return;
    const pairs: Array<{ fromOwner: Owner; fromAcc: BankAccount; toOwner: Owner; toAcc: BankAccount }> = [];
    if (sells) {
      for (const acc of cand.accounts)
        if (acc.pays)
          pairs.push({ fromOwner: ownerOf.get(cand.id)!, fromAcc: acc, toOwner: customerOwner, toAcc: customerOwner.accounts[0] });
    } else {
      for (const to of cand.accounts)
        if (to.receives)
          for (const from of customerOwner.accounts)
            if (from.pays) pairs.push({ fromOwner: customerOwner, fromAcc: from, toOwner: ownerOf.get(cand.id)!, toAcc: to });
    }
    for (const pr of pairs) {
      for (const m of METHODS) {
        const at = arrives.get(m);
        if (at === undefined) continue;
        if (cand.methods && !cand.methods.includes(m)) continue;
        if (input.limits.methods[m].needs === "card" && (pr.fromAcc.hasCard === false || pr.toAcc.hasCard === false))
          continue;
        // Any account can send by شبا; it must be paid INTO a known one.
        if (input.limits.methods[m].needs === "sheba" && pr.toAcc.hasSheba === false)
          continue;
        channels.push({
          cand,
          order,
          method: m,
          from: { owner: pr.fromOwner.id, accountId: pr.fromAcc.id },
          fromOwner: pr.fromOwner,
          fromAcc: pr.fromAcc,
          to: { owner: pr.toOwner.id, accountId: pr.toAcc.id },
          toKey: accKey(pr.toOwner.id, pr.toAcc.id),
          arrivesAt: at,
        });
      }
    }
  });
  return { ctx: { input, ledger, capacity, customerOwner, sellCustomer }, channels, late };
}

function greedy(ctx: Ctx, channels: Channel[], amount: bigint, nextSeq: () => string): Part[] {
  const parts: Part[] = [];
  let remaining = amount;
  for (const tier of [0, 1]) {
    const inTier = channels.filter((ch) => tierOf(ch.cand.role) === tier);
    while (remaining > 0n) {
      let best: { ch: Channel; cap: bigint } | null = null;
      for (const ch of inTier) {
        const cap = channelCap(ctx, ch, remaining);
        if (cap === 0n) continue;
        if (
          !best ||
          cap > best.cap ||
          (cap === best.cap &&
            (ch.arrivesAt < best.ch.arrivesAt || (ch.arrivesAt === best.ch.arrivesAt && ch.order < best.ch.order)))
        )
          best = { ch, cap };
      }
      if (!best) break;
      const part: Part = {
        id: nextSeq(),
        candidateId: best.ch.cand.id,
        role: best.ch.cand.role,
        method: best.ch.method,
        amount: best.cap,
        from: best.ch.from,
        to: best.ch.to,
        arrivesAt: best.ch.arrivesAt,
      };
      ctx.ledger.apply(part);
      parts.push(part);
      remaining -= best.cap;
    }
  }
  return parts;
}

const sum = (parts: Part[]) => parts.reduce((s, p) => s + p.amount, 0n);

function seqFrom(existing: Part[]): () => string {
  let n = existing.reduce((mx, p) => Math.max(mx, Number(/^p(\d+)$/.exec(p.id)?.[1] ?? 0)), 0);
  return () => `p${++n}`;
}

/** Split `input.amount` into the fewest parts within every limit; report any shortfall. */
export function splitPayment(input: SplitInput): SplitResult {
  const { ctx, channels, late } = buildContext(input, new Set());
  const parts = greedy(ctx, channels, input.amount, seqFrom([]));
  const total = sum(parts);
  return { parts, total, shortfall: input.amount - total, lateMethods: late };
}

export interface PlanState {
  /** The input the plan was made from (usage must NOT already include the plan's parts). */
  input: SplitInput;
  parts: Part[];
  /** Candidates who declined earlier parts of this deal; they get no new parts. */
  declinedBy?: string[];
}

export interface ReassignResult extends SplitResult {
  /** The replacement parts only (one declined part may be divided into several). */
  newParts: Part[];
  declinedBy: string[];
}

/**
 * A representative declined (or did not accept within 30 minutes) one part.
 * Keeps every other part, applies their use of the limits, and splits the
 * declined amount again among everyone who has not declined. `state.input.now`
 * should be the time of the decline, so arrival times are current.
 */
export function reassign(declined: Part, state: PlanState): ReassignResult {
  if (!state.parts.some((p) => p.id === declined.id)) throw new Error(`part ${declined.id} is not in the plan`);
  const kept = state.parts.filter((p) => p.id !== declined.id);
  const declinedBy = [...new Set([...(state.declinedBy ?? []), declined.candidateId])];
  const { ctx, channels, late } = buildContext(state.input, new Set(declinedBy));
  for (const p of kept) ctx.ledger.apply(p);
  const newParts = greedy(ctx, channels, declined.amount, seqFrom(state.parts));
  const parts = [...kept, ...newParts];
  const total = sum(parts);
  return { parts, newParts, total, shortfall: state.input.amount - total, lateMethods: late, declinedBy };
}

/**
 * Every rule a plan breaks, as readable strings (empty = valid). Checks a plan
 * the sarraf edited before it is sent, with the same limits as the splitter.
 */
export function planViolations(input: SplitInput, parts: Part[]): string[] {
  const out: string[] = [];
  const { ctx, channels } = buildContext(input, new Set());
  const ids = new Set<string>();
  for (const p of parts) {
    if (ids.has(p.id)) out.push(`${p.id}: duplicate part id`);
    ids.add(p.id);
    if (p.amount <= 0n) {
      out.push(`${p.id}: amount must be positive`);
      continue;
    }
    const ch = channels.find(
      (c) =>
        c.cand.id === p.candidateId &&
        c.method === p.method &&
        c.from.owner === p.from.owner &&
        c.from.accountId === p.from.accountId &&
        c.to.owner === p.to.owner &&
        c.to.accountId === p.to.accountId,
    );
    if (!ch) {
      out.push(`${p.id}: no such channel (wrong account, direction, method needs, or arrives after the promised time)`);
      continue;
    }
    const cap = channelCap(ctx, ch, p.amount);
    if (cap < p.amount) out.push(`${p.id}: ${p.amount} exceeds what this channel may carry (${cap})`);
    ctx.ledger.apply(p);
  }
  const total = sum(parts);
  if (total > input.amount) out.push(`parts total ${total} exceeds amount ${input.amount}`);
  return out;
}

/* -------------------------------------------------------------------------- */
/* Over several days (a large order's promised finish time)                   */
/* -------------------------------------------------------------------------- */

/**
 * One day of a plan: when its transfers are made, and the candidates and
 * customer as they stand THAT day (usage already planned for that day by other
 * deals included; this plan's earlier days are added here).
 */
export interface PlanDay {
  /** Epoch ms. Day 0 is now; later days start at a working hour. */
  now: number;
  candidates: Candidate[];
  customer: SellCustomer | BuyCustomer;
}

export interface DayPart extends Part {
  /** Index into the days: the day this transfer is made. */
  day: number;
}

export interface PlanBase {
  amount: bigint;
  direction: Direction;
  /** Epoch ms. */
  promisedBy: number;
  limits: BankLimits;
}

export interface DaysResult {
  parts: DayPart[];
  total: bigint;
  shortfall: bigint;
  /** Methods day 0 leaves out as arriving after the promised time. */
  lateMethods: Method[];
}

/** This plan's use so far: toman per candidate, and per sending account this month. */
interface Carry {
  used: Map<string, bigint>;
  month: Map<string, bigint>;
}

function applyCarry(base: PlanBase, day: PlanDay, carry: Carry): SplitInput["candidates"] {
  const sells = base.direction === "customerSells";
  return day.candidates.map((c) => {
    const used = carry.used.get(c.id) ?? 0n;
    const accounts = c.accounts.map((a) => {
      const extra = carry.month.get(accKey(c.id, a.id)) ?? 0n;
      if (extra === 0n) return a;
      const u = a.usage ?? {};
      return { ...a, usage: { ...u, sentThisMonth: (u.sentThisMonth ?? 0n) + extra } };
    });
    if (sells) {
      const all = (c.readyAllDays ?? c.readyToPay) - used;
      return { ...c, accounts, readyToPay: min2(c.readyToPay, all > 0n ? all : 0n) };
    }
    // Toman a representative takes in stays with it: it counts against the next day's room.
    return { ...c, accounts, held: (c.held ?? 0n) + used };
  });
}

function carryCustomer(base: PlanBase, day: PlanDay, carry: Carry): SellCustomer | BuyCustomer {
  if (base.direction === "customerSells") return day.customer;
  const bc = day.customer as BuyCustomer;
  return {
    accounts: bc.accounts.map((a) => {
      const extra = carry.month.get(accKey(CUSTOMER, a.id)) ?? 0n;
      if (extra === 0n) return a;
      const u = a.usage ?? {};
      return { ...a, usage: { ...u, sentThisMonth: (u.sentThisMonth ?? 0n) + extra } };
    }),
  };
}

function carryPart(carry: Carry, p: Part): void {
  carry.used.set(p.candidateId, (carry.used.get(p.candidateId) ?? 0n) + p.amount);
  const k = accKey(p.from.owner, p.from.accountId);
  carry.month.set(k, (carry.month.get(k) ?? 0n) + p.amount);
}

/**
 * Split over the days up to the promised finish time: as much as possible on
 * day 0, then the rest on each following day, every day within that day's
 * limits (the per-day limits start again; this plan's own transfers carry into
 * the month's and into the candidates' toman). Fewest parts first, as each day
 * is the splitter's greedy. Days after the promised time are not used.
 */
export function splitOverDays(base: PlanBase, days: PlanDay[]): DaysResult {
  const carry: Carry = { used: new Map(), month: new Map() };
  const parts: DayPart[] = [];
  let remaining = base.amount;
  let lateMethods: Method[] = [];
  let seq = 0;
  days.forEach((day, k) => {
    if (remaining <= 0n || day.now > base.promisedBy) return;
    const r = splitPayment({
      amount: remaining,
      direction: base.direction,
      now: day.now,
      promisedBy: base.promisedBy,
      candidates: applyCarry(base, day, carry),
      limits: base.limits,
      customer: carryCustomer(base, day, carry),
    });
    if (k === 0) lateMethods = r.lateMethods;
    for (const p of r.parts) {
      carryPart(carry, p);
      parts.push({ ...p, id: `p${++seq}`, day: k });
    }
    remaining -= r.total;
  });
  const total = sum(parts);
  return { parts, total, shortfall: base.amount - total, lateMethods };
}

/** Every rule a plan over several days breaks (an edited one too), day by day; empty = valid. */
export function planViolationsOverDays(base: PlanBase, days: PlanDay[], parts: DayPart[]): string[] {
  const out: string[] = [];
  const carry: Carry = { used: new Map(), month: new Map() };
  const ids = new Set<string>();
  for (const p of parts) {
    if (ids.has(p.id)) out.push(`${p.id}: duplicate part id`);
    ids.add(p.id);
    if (!Number.isInteger(p.day) || p.day < 0 || p.day >= days.length) out.push(`${p.id}: no such day`);
  }
  days.forEach((day, k) => {
    const today = parts.filter((p) => p.day === k);
    if (!today.length) return;
    if (day.now > base.promisedBy) {
      out.push(...today.map((p) => `${p.id}: that day is after the promised time`));
      return;
    }
    const input: SplitInput = {
      amount: base.amount,
      direction: base.direction,
      now: day.now,
      promisedBy: base.promisedBy,
      candidates: applyCarry(base, day, carry),
      limits: base.limits,
      customer: carryCustomer(base, day, carry),
    };
    out.push(...planViolations(input, today).filter((v) => !v.startsWith("parts total")));
    for (const p of today) carryPart(carry, p);
  });
  const total = sum(parts);
  if (total > base.amount) out.push(`parts total ${total} exceeds amount ${base.amount}`);
  return out;
}
