/**
 * Maintainer operations dashboard: GET /admin/ops.
 *
 * One payload for the things that need a human before they hurt someone:
 *   - every pending passkey recovery (a malicious sarraf can start a 72h
 *     recovery on a member who may not notice; the maintainer can);
 *   - the paymaster's EntryPoint deposit vs. its burn rate, per sarraf;
 *   - the bundler's executor / utility gas balances;
 *   - FeeTreasury payouts waiting out their 7-day delay;
 *   - the issuance fee: network volume against its $10M switch, the rate, the
 *     fees collected and every sarraf's early-adopter exemption;
 *   - protocol state (TVL, caps, pause, certification band) and indexer lag.
 *
 * It is all public chain data, but it is a maintainer view: the caller needs a
 * read session (POST /session/challenge + /session, ramp-routes.ts) whose
 * address is the deployment's on-chain ProtocolGuard.maintainer().
 *
 * Event-derived sections are pure functions of the indexed log (opsFromEvents,
 * tested with fixtures); live balances come from the injected OpsChain, each
 * read failing on its own (null + error) so one dead RPC call never blanks
 * the screen.
 */
import type { FastifyInstance } from "fastify";
import { allEvents, getLastBlock, type DB } from "./db.js";
import {
  certBand,
  certStatus,
  certificationFloor,
  exitFloor,
  knownSarrafs,
  sarrafSupply,
  sponsorOf,
  twab,
  supplyCheckpoints,
  type CertBand,
} from "./derive.js";
import { loadProfileStore } from "./profiles.js";
import { activeHandles, initDirectorySchema } from "./directory.js";
import type { IndexedEvent } from "./types.js";

const lc = (s: string | undefined) => (s ?? "").toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 86_400;
/** ProtocolGuard.COOLDOWN: a new pause is refused for 7 days after the last one ends. */
export const PAUSE_COOLDOWN_SECONDS = 7 * DAY;
/** The v1 default per-sarraf issuance cap before any DefaultSarrafCapSet:
 *  type(uint256).max, i.e. no limit. */
export const DEFAULT_SARRAF_CAP = 2n ** 256n - 1n;

// ------------------------------------------------------------------ types

export interface PendingRecovery {
  /** Who filed it; for "dovizir" the `sarraf` field is the recovery signer. */
  kind: "sarraf" | "dovizir";
  account: string;
  handle: string | null;
  sarraf: string;
  sarrafName: string | null;
  startedAt: number;
  executesAt: number;
  secondsLeft: number;
  /** pending: inside the veto window; executable: delay over, not run; executing: chunked execute under way. */
  status: "pending" | "executable" | "executing";
  txHash: string;
  /** Has the account a web-push subscription? null = push not deployed on this indexer. */
  push: boolean | null;
}

export interface GasWindow {
  ops: number;
  failed: number;
  /** Wei (CELO, 18 decimals). */
  gas: string;
}

export interface SarrafGas {
  /** The sarraf whose budget the op counted against; ZERO = the always-sponsored recovery veto. */
  sarraf: string;
  name: string | null;
  d1: GasWindow;
  d7: GasWindow;
}

export interface PendingPayout {
  id: string;
  to: string;
  amount: string;
  reason: string;
  proposedAt: number;
  readyAt: number;
  secondsLeft: number;
  txHash: string;
}

export interface SarrafRow {
  sarraf: string;
  name: string | null;
  certified: boolean;
  /** Hawala in the tranche == USDT in the pool for it. */
  supply: string;
  cap: string;
  /** supply / cap, basis points. */
  utilisationBps: number;
  twab: string;
  band: CertBand;
}

export interface OpsFromEvents {
  recoveries: PendingRecovery[];
  gas: { d1: GasWindow; d7: GasWindow; perSarraf: SarrafGas[]; burnPerDay: string };
  payouts: PendingPayout[];
  /** Sum of every IssuanceFeeCharged, ever. */
  issuanceFeesCollected: string;
  protocol: {
    tvl: string;
    floor: string;
    exitFloor: string;
    certifiedCount: number;
    defaultSarrafCap: string;
    pause: { paused: boolean; pausedUntil: number; cooldownEndsAt: number; canPause: boolean };
    sarrafs: SarrafRow[];
    /** Certified sarrafs whose TWAB is inside (or under) the 90–100% hysteresis band. */
    nearFloor: string[];
  };
}

export interface OpsChain {
  head(): Promise<bigint>;
  /** Unix seconds of the latest block: the clock every "time left" uses. */
  headTime?(): Promise<number>;
  /** The paymaster's stake (EntryPoint.getDepositInfo); `deposit` is the
   *  MAINTAINER's own balance in it (maintainerFund), not the sarrafs' tanks. */
  paymasterInfo(): Promise<{ deposit: bigint; staked: boolean; stake: bigint; unstakeDelaySec: number; withdrawTime: number }>;
  balance(address: string): Promise<bigint>;
  fund(): Promise<{ total: bigint; overseeing: bigint; maintenance: bigint }>;
  /** The issuance fee's on-chain state, with these sarrafs' standing. */
  issuance(sarrafs: string[]): Promise<IssuanceState>;
}

export interface IssuanceState {
  totalIssued: bigint;
  activatedAt: number;
  deployedAt: number;
  rateBps: number;
  /** USDT sitting in the FeeTreasury (fees not yet paid out). */
  treasuryBalance: bigint;
  sarrafs: { sarraf: string; issuedBeforeFee: bigint; earlyAdopter: boolean; exempt: boolean }[];
}

export interface OpsAddresses {
  paymaster: string;
  entryPoint: string;
  feeTreasury: string;
  insuranceFund: string;
  recoveryModule: string;
  executor: string;
  utility: string;
}

// ------------------------------------------------------------- derivation

export function opsFromEvents(
  events: IndexedEvent[],
  now: number,
  opts: {
    names?: Record<string, string | undefined>;
    push?: (account: string) => boolean | null;
    /** account → @handle (the directory's, off chain). */
    handles?: Map<string, string>;
  } = {},
): OpsFromEvents {
  const name = (a: string) => opts.names?.[lc(a)] ?? null;
  const handleOf = opts.handles ?? new Map<string, string>();

  // ---- recoveries ----
  const rec = new Map<string, { sarraf: string; startedAt: number; readyAt: number; txHash: string; started: boolean }>();
  // Dovizir's own requests, keyed apart: an account can have one of each.
  const dov = new Map<string, { sarraf: string; startedAt: number; readyAt: number; txHash: string; started: boolean }>();
  let issuanceFees = 0n;
  // ---- payouts ----
  const pay = new Map<string, PendingPayout>();
  // ---- guard ----
  let pausedUntil = 0;
  let defaultCap = DEFAULT_SARRAF_CAP;
  const capOverride = new Map<string, bigint>();
  // ---- gas ----
  const sponsoredBy = new Map<string, string>(); // txHash:sender → sarraf
  const ops: { t: number; sender: string; tx: string; cost: bigint; ok: boolean }[] = [];

  for (const e of events) {
    switch (e.contract) {
      case "reservePool":
        if (e.event === "IssuanceFeeCharged") issuanceFees += BigInt(e.args.fee);
        break;
      case "recoveryModule": {
        const acct = lc(e.args.account);
        if (e.event === "DovizirRecoveryInitiated")
          dov.set(acct, { sarraf: lc(e.args.recoverer), startedAt: e.blockTime, readyAt: Number(e.args.readyAt), txHash: e.txHash, started: false });
        else if (e.event === "DovizirRecoveryCancelled") dov.delete(acct);
        else if (e.event === "RecoveryInitiated")
          rec.set(acct, { sarraf: lc(e.args.sarraf), startedAt: e.blockTime, readyAt: Number(e.args.readyAt), txHash: e.txHash, started: false });
        else if (e.event === "RecoveryProgress") {
          const r = rec.get(acct) ?? dov.get(acct);
          if (r) r.started = true;
        } else if (e.event === "RecoveryCancelled") rec.delete(acct);
        else if (e.event === "RecoveryExecuted") {
          rec.delete(acct);
          dov.delete(acct);
        }
        break;
      }
      case "feeTreasury":
        if (e.event === "PayoutProposed")
          pay.set(e.args.id, {
            id: e.args.id,
            to: lc(e.args.to),
            amount: e.args.amount,
            reason: e.args.reason ?? "",
            proposedAt: e.blockTime,
            readyAt: Number(e.args.readyAt),
            secondsLeft: 0,
            txHash: e.txHash,
          });
        else if (e.event === "PayoutCancelled" || e.event === "PayoutExecuted") pay.delete(e.args.id);
        break;
      case "protocolGuard":
        if (e.event === "Paused") pausedUntil = Number(e.args.until);
        else if (e.event === "Unpaused") pausedUntil = e.blockTime;
        else if (e.event === "DefaultSarrafCapSet") defaultCap = BigInt(e.args.cap);
        else if (e.event === "SarrafCapSet") capOverride.set(lc(e.args.sarraf), BigInt(e.args.cap));
        break;
      case "paymaster":
        if (e.event === "Sponsored") sponsoredBy.set(`${e.txHash}:${lc(e.args.sender)}`, lc(e.args.sarraf));
        break;
      case "entryPoint":
        if (e.event === "UserOperationEvent")
          ops.push({ t: e.blockTime, sender: lc(e.args.sender), tx: e.txHash, cost: BigInt(e.args.actualGasCost), ok: e.args.success === "true" });
        break;
    }
  }

  const recoveries: PendingRecovery[] = [
    ...[...rec].map((e) => [...e, "sarraf" as const] as const),
    ...[...dov].map((e) => [...e, "dovizir" as const] as const),
  ]
    .map(([account, r, kind]) => ({
      kind,
      account,
      handle: handleOf.get(account) ?? null,
      sarraf: r.sarraf,
      sarrafName: name(r.sarraf),
      startedAt: r.startedAt,
      executesAt: r.readyAt,
      secondsLeft: Math.max(0, r.readyAt - now),
      status: r.started ? ("executing" as const) : now >= r.readyAt ? ("executable" as const) : ("pending" as const),
      txHash: r.txHash,
      push: opts.push ? opts.push(account) : null,
    }))
    .sort((a, b) => a.executesAt - b.executesAt);

  const payouts = [...pay.values()]
    .map((p) => ({ ...p, secondsLeft: Math.max(0, p.readyAt - now) }))
    .sort((a, b) => a.readyAt - b.readyAt);

  // Gas: the EntryPoint's actualGasCost is the full charge to our deposit
  // (the paymaster's own Sponsored figure excludes postOp). Attribution comes
  // from Sponsored in the same tx; failing that, the sender's sponsor.
  const certifiedNow = new Set(knownSarrafs(events).filter((s) => certStatus(events, s)));
  const empty = (): GasWindow => ({ ops: 0, failed: 0, gas: "0" });
  const add = (w: GasWindow, cost: bigint, ok: boolean) => {
    w.ops += 1;
    if (!ok) w.failed += 1;
    w.gas = (BigInt(w.gas) + cost).toString();
  };
  const d1 = empty();
  const d7 = empty();
  const per = new Map<string, SarrafGas>();
  let sponsorCache: Map<string, string> | null = null;
  const attribute = (sender: string, tx: string) => {
    const s = sponsoredBy.get(`${tx}:${sender}`);
    if (s !== undefined) return s;
    if (certifiedNow.has(sender)) return sender;
    sponsorCache ??= new Map();
    if (!sponsorCache.has(sender)) sponsorCache.set(sender, sponsorOf(events, sender) ?? ZERO);
    return sponsorCache.get(sender)!;
  };
  for (const o of ops) {
    if (o.t <= now - 7 * DAY) continue;
    const sarraf = attribute(o.sender, o.tx);
    const row = per.get(sarraf) ?? { sarraf, name: name(sarraf), d1: empty(), d7: empty() };
    per.set(sarraf, row);
    add(d7, o.cost, o.ok);
    add(row.d7, o.cost, o.ok);
    if (o.t > now - DAY) {
      add(d1, o.cost, o.ok);
      add(row.d1, o.cost, o.ok);
    }
  }
  const perSarraf = [...per.values()].sort((a, b) => (BigInt(b.d7.gas) > BigInt(a.d7.gas) ? 1 : BigInt(b.d7.gas) < BigInt(a.d7.gas) ? -1 : 0));
  // Burn rate: the faster of the 7-day average and the last 24h, so a sudden
  // burst (someone draining the deposit) shows up today, not in a week.
  // Only what the maintainer pays itself (vetoes, account security) drains its
  // balance; sarrafs pay the rest from their tanks.
  const own = per.get(ZERO);
  const own1 = BigInt(own?.d1.gas ?? 0);
  const avg7 = BigInt(own?.d7.gas ?? 0) / 7n;
  const burnPerDay = own1 > avg7 ? own1 : avg7;

  // ---- protocol ----
  const floor = certificationFloor(events);
  let tvl = 0n;
  const sarrafs: SarrafRow[] = knownSarrafs(events).map((s) => {
    const supply = sarrafSupply(events, s);
    tvl += supply;
    const ov = capOverride.get(s);
    const cap = ov && ov > 0n ? ov : defaultCap;
    const tw = twab(supplyCheckpoints(events, s), now);
    return {
      sarraf: s,
      name: name(s),
      certified: certifiedNow.has(s),
      supply: supply.toString(),
      cap: cap.toString(),
      utilisationBps: cap === 0n ? 0 : Number((supply * 10_000n) / cap),
      twab: tw.toString(),
      band: certBand(tw, floor),
    };
  });
  sarrafs.sort((a, b) => b.utilisationBps - a.utilisationBps);
  const paused = now < pausedUntil;
  const cooldownEndsAt = pausedUntil ? pausedUntil + PAUSE_COOLDOWN_SECONDS : 0;

  return {
    recoveries,
    gas: { d1, d7, perSarraf, burnPerDay: burnPerDay.toString() },
    payouts,
    issuanceFeesCollected: issuanceFees.toString(),
    protocol: {
      tvl: tvl.toString(),
      floor: floor.toString(),
      exitFloor: exitFloor(floor).toString(),
      certifiedCount: certifiedNow.size,
      defaultSarrafCap: defaultCap.toString(),
      pause: { paused, pausedUntil, cooldownEndsAt, canPause: !paused && now >= cooldownEndsAt },
      sarrafs,
      nearFloor: sarrafs.filter((s) => s.certified && s.band !== "certified").map((s) => s.sarraf),
    },
  };
}

/**
 * Push-notification lookup, guarded: the push_subscriptions table ships with
 * the push feature and may not exist on this indexer. Returns null when it
 * does not (the dashboard then says "unknown", not "no").
 */
export function pushLookup(db: DB): ((account: string) => boolean) | null {
  const t = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'push_subscriptions'").get();
  if (!t) return null;
  const cols = (db.prepare("PRAGMA table_info(push_subscriptions)").all() as { name: string }[]).map((c) => c.name);
  const col = ["account", "address", "member", "party", "owner", "wallet"].find((c) => cols.includes(c));
  if (!col) return null;
  const set = new Set(
    (db.prepare(`SELECT DISTINCT lower(${col}) AS a FROM push_subscriptions`).all() as { a: string }[]).map((r) => r.a),
  );
  return (account) => set.has(lc(account));
}

// ------------------------------------------------------------------ route

export interface OpsDeps {
  db: DB;
  chainId: number;
  startBlock: bigint;
  addresses: OpsAddresses;
  chain: OpsChain;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer: () => Promise<string | null>;
  profilesPath: string;
  now?: () => number;
}

const settle = async <T>(p: () => Promise<T>): Promise<{ value: T | null; error?: string }> => {
  try {
    return { value: await p() };
  } catch (e) {
    return { value: null, error: String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).slice(0, 200) };
  }
};

export function registerOpsRoutes(app: FastifyInstance, deps: OpsDeps): void {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const A = deps.addresses;
  const set = (a: string) => !!a && lc(a) !== ZERO;
  initDirectorySchema(deps.db);

  app.get("/admin/ops", async (req, reply) => {
    const who = deps.reader(req as never);
    if (!who) return reply.code(401).send({ error: "sign in to read: POST /session/challenge, then /session" });
    let maintainer: string | null = null;
    try {
      maintainer = await deps.maintainer();
    } catch {
      maintainer = null;
    }
    if (!maintainer) return reply.code(503).send({ error: "maintainer unknown (chain unreachable)" });
    if (lc(maintainer) !== lc(who)) return reply.code(403).send({ error: "maintainer only" });

    // "Time left" and the 24h/7d windows are measured in CHAIN time: the
    // RecoveryModule and FeeTreasury compare block.timestamp, so that is when a
    // recovery becomes executable. The host clock is only the fallback (a
    // drifting host, or a fork whose clock was warped, must not misreport).
    const chainNow = deps.chain.headTime ? await settle(() => deps.chain.headTime!()) : { value: null };
    const t = chainNow.value ?? now();
    const events = allEvents(deps.db);
    const store = loadProfileStore(deps.profilesPath);
    const names = Object.fromEntries(Object.entries(store).map(([k, v]) => [k, v.name]));
    const push = pushLookup(deps.db);
    const ev = opsFromEvents(events, t, { names, push: push ?? undefined, handles: activeHandles(deps.db) });

    const [head, pm, ex, ut, fund, fee] = await Promise.all([
      settle(() => deps.chain.head()),
      set(A.paymaster) && set(A.entryPoint) ? settle(() => deps.chain.paymasterInfo()) : Promise.resolve({ value: null, error: "paymaster not configured" }),
      set(A.executor) ? settle(() => deps.chain.balance(A.executor)) : Promise.resolve({ value: null, error: "not configured" }),
      set(A.utility) ? settle(() => deps.chain.balance(A.utility)) : Promise.resolve({ value: null, error: "not configured" }),
      set(A.insuranceFund) ? settle(() => deps.chain.fund()) : Promise.resolve({ value: null, error: "not configured" }),
      settle(() => deps.chain.issuance(ev.protocol.sarrafs.map((s) => s.sarraf))),
    ]);
    const last = getLastBlock(deps.db, deps.startBlock);
    const burn = BigInt(ev.gas.burnPerDay);
    const deposit = pm.value?.deposit ?? null;

    return {
      generatedAt: t,
      chainId: deps.chainId,
      pushTracked: push !== null,
      recoveries: ev.recoveries,
      paymaster: {
        address: lc(A.paymaster),
        deposit: deposit?.toString() ?? null,
        staked: pm.value?.staked ?? null,
        stake: pm.value?.stake.toString() ?? null,
        unstakeDelaySec: pm.value?.unstakeDelaySec ?? null,
        withdrawTime: pm.value?.withdrawTime ?? null,
        error: pm.error ?? null,
        ...ev.gas,
        // null = no burn in the last 7 days (the deposit is not draining).
        daysLeft: deposit === null || burn === 0n ? null : Number((deposit * 100n) / burn) / 100,
      },
      wallets: [
        { role: "executor", address: lc(A.executor), balance: ex.value?.toString() ?? null, error: ex.error ?? null },
        { role: "utility", address: lc(A.utility), balance: ut.value?.toString() ?? null, error: ut.error ?? null },
      ],
      treasury: {
        address: lc(A.feeTreasury),
        pending: ev.payouts,
        pendingTotal: ev.payouts.reduce((s, p) => s + BigInt(p.amount), 0n).toString(),
        fund: fund.value
          ? { total: fund.value.total.toString(), overseeing: fund.value.overseeing.toString(), maintenance: fund.value.maintenance.toString() }
          : null,
        fundError: fund.error ?? null,
      },
      protocol: ev.protocol,
      issuance: {
        collected: ev.issuanceFeesCollected,
        state: fee.value
          ? {
              totalIssued: fee.value.totalIssued.toString(),
              activatedAt: fee.value.activatedAt,
              deployedAt: fee.value.deployedAt,
              rateBps: fee.value.rateBps,
              treasuryBalance: fee.value.treasuryBalance.toString(),
              sarrafs: fee.value.sarrafs.map((s) => ({
                ...s,
                name: names[lc(s.sarraf)] ?? null,
                issuedBeforeFee: s.issuedBeforeFee.toString(),
              })),
            }
          : null,
        error: fee.error ?? null,
      },
      indexer: {
        lastSyncedBlock: last.toString(),
        head: head.value?.toString() ?? null,
        lag: head.value === null ? null : Number(head.value > last ? head.value - last : 0n),
        error: head.error ?? null,
      },
    };
  });
}
