/**
 * Event-sync loop: getLogs from the deployed M1 contracts, decode with the SDK
 * ABIs, and persist idempotently. Tracks a block cursor; on every poll it
 * re-scans the last `reorgDepth` blocks (delete-then-reinsert) so a shallow
 * reorg self-heals without a full resync.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseAbiItem, type AbiEvent } from "viem";
import {
  iouTokenAbi,
  reservePoolAbi,
  insuranceFundAbi,
  sarrafRegistryAbi,
  memberRegistryAbi,
  noteVaultAbi,
  escrowAbi,
  shopEscrowAbi,
  sealedPayAbi,
} from "@dovizir/sdk";
import type { IndexerConfig } from "./config.js";
import { makeClient } from "./config.js";
import {
  type DB,
  deleteEventsBetween,
  deleteEventsFrom,
  getLastBlock,
  markSerialSettled,
  setLastBlock,
  upsertEvents,
} from "./db.js";
import type { ContractName, IndexedEvent } from "./types.js";
import { applyOrderEvent } from "./ramp.js";
import { findClaimedOnRampOrder, ordersSettledBy, updateOrder } from "./ramp-store.js";
import { statusFromEvent } from "./p2p.js";
import { patchOrderFromChain, upsertCreatedOrder } from "./p2p-store.js";
import { CHAIN_PUSH_MAX_AGE_S, type Notifier } from "./push.js";
import { pruneReorgedRecoveryAlerts, recordRecoveryEvents } from "./recovery-alerts.js";
import { redact } from "./redact.js";
import {
  paymasterEvents,
  protocolGuardEvents,
  recoveryModuleEvents,
  userOperationEvent,
} from "./ops-abi.js";

export interface Source {
  name: ContractName;
  address: `0x${string}`;
  events: AbiEvent[];
  /** Indexed-topic filter (single-event sources only), e.g. the EntryPoint's paymaster. */
  args?: Record<string, unknown>;
}

/** The M1 sources a DB synced before per-source tracking holds history for. */
const CORE_SOURCES: ContractName[] = [
  "iouToken", "reservePool", "insuranceFund", "sarrafRegistry", "memberRegistry", "noteVault", "escrow",
];
const sourceKey = (s: { name: string; address: string }) => `${s.name}:${s.address.toLowerCase()}`;

const eventsOf = (abi: readonly unknown[]): AbiEvent[] =>
  abi.filter((x): x is AbiEvent => (x as { type?: string }).type === "event");

export function buildSources(cfg: IndexerConfig): Source[] {
  const specs: Array<[ContractName, `0x${string}`, readonly unknown[]]> = [
    // Without approvals: anyone can emit them for next to nothing, and nothing here reads them.
    ["iouToken", cfg.addresses.iouToken, eventsOf(iouTokenAbi).filter((e) => e.name !== "ApprovalForAll")],
    ["reservePool", cfg.addresses.reservePool, reservePoolAbi],
    ["insuranceFund", cfg.addresses.insuranceFund, insuranceFundAbi],
    ["sarrafRegistry", cfg.addresses.sarrafRegistry, sarrafRegistryAbi],
    ["memberRegistry", cfg.addresses.memberRegistry, memberRegistryAbi],
    ["noteVault", cfg.addresses.noteVault, noteVaultAbi],
    ["escrow", cfg.addresses.escrow, escrowAbi],
  ];
  const ZERO = "0x0000000000000000000000000000000000000000";
  const a = cfg.addresses;
  const live = (x: string | undefined): x is `0x${string}` => !!x && x !== ZERO;
  const ops: Array<[ContractName, `0x${string}` | undefined, readonly unknown[]]> = [
    // Also feeds the recovery-started push schedule (recovery-alerts.ts).
    ["recoveryModule", a.recoveryModule, recoveryModuleEvents],
    ["protocolGuard", live(a.protocolGuard) ? a.protocolGuard : cfg.protocolGuard, protocolGuardEvents],
    ["paymaster", a.paymaster, paymasterEvents],
    ["shopEscrow", a.shopEscrow, shopEscrowAbi],
    ["sealedPay", a.sealedPay, sealedPayAbi],
  ];
  const out: Source[] = [...specs, ...ops]
    .filter((x): x is [ContractName, `0x${string}`, readonly unknown[]] => live(x[1]))
    .map(([name, address, abi]) => ({ name, address, events: eventsOf(abi) }));
  // Sponsored user operations: the EntryPoint is shared by every paymaster on
  // the chain, so its log stream is narrowed by the indexed `paymaster` topic.
  if (live(a.entryPoint) && live(a.paymaster))
    out.push({ name: "entryPoint", address: a.entryPoint, events: [userOperationEvent as AbiEvent], args: { paymaster: a.paymaster } });
  return out;
}

/** Serialize decoded args to JSON scalars (bigint→string, hex lowercased). */
function serializeArgs(args: Record<string, unknown> | readonly unknown[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!args || Array.isArray(args)) return out;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "bigint") out[k] = v.toString();
    else if (typeof v === "string") out[k] = v.startsWith("0x") ? v.toLowerCase() : v;
    else if (Array.isArray(v)) out[k] = JSON.stringify(v.map((x) => (typeof x === "bigint" ? x.toString() : x)));
    else if (v === undefined || v === null) out[k] = "";
    else out[k] = String(v);
  }
  return out;
}

export interface SyncDeps {
  db: DB;
  cfg: IndexerConfig;
  client: ReturnType<typeof makeClient>;
  sources: Source[];
  log?: (msg: string) => void;
  /** Web push for chain-driven events (join approved, recovery started, on-ramp settled). */
  notify?: Notifier;
  /** Runs after every successful pass (the recovery-alert schedule tick). */
  afterSync?: () => void;
}

/**
 * getLogs over [from, to], halving the range when the RPC refuses it. Providers cap the
 * number of results of one call (forno: 20,000) and each words that error its own way, so
 * any failure splits; a real outage fails at the first single block, a few calls later.
 */
async function splitLogs<T>(get: (r: { fromBlock: bigint; toBlock: bigint }) => Promise<T[]>, from: bigint, to: bigint): Promise<T[]> {
  try {
    return await get({ fromBlock: from, toBlock: to });
  } catch (err) {
    if (from >= to) throw err;
    const mid = (from + to) / 2n;
    return (await splitLogs(get, from, mid)).concat(await splitLogs(get, mid + 1n, to));
  }
}

/** One sync pass from `fromBlock` to the chain head. Returns the new cursor. */
export async function syncOnce(deps: SyncDeps): Promise<bigint> {
  const { db, cfg, client, sources } = deps;
  const head = await client.getBlockNumber();
  let from = getLastBlock(db, cfg.startBlock);

  // Reorg safety: rewind the cursor and re-scan the tail. Each page's old events
  // are dropped in the same synchronous step that writes its fresh ones, so a
  // reader between two awaits never sees the tail missing (on a short chain the
  // tail is all of it: the certified sarrafs and every membership).
  from = from > cfg.reorgDepth ? from - cfg.reorgDepth : cfg.startBlock;

  const blockTimeCache = new Map<bigint, number>();
  const resolveTime = async (bn: bigint): Promise<number> => {
    const cached = blockTimeCache.get(bn);
    if (cached !== undefined) return cached;
    const block = await client.getBlock({ blockNumber: bn });
    const t = Number(block.timestamp);
    blockTimeCache.set(bn, t);
    return t;
  };

  // A source added after this DB was first synced (the ops sources, or a new
  // address) has no history below the cursor: backfill it alone from
  // START_BLOCK (the deploy block) up to where the main scan begins.
  const synced = syncedSources(db);
  const fresh = synced ? sources.filter((s) => !synced.has(sourceKey(s)) && !(synced.has("*core*") && CORE_SOURCES.includes(s.name))) : [];
  if (fresh.length && from > cfg.startBlock) {
    await scanRange(deps, fresh, cfg.startBlock, from - 1n, resolveTime);
    deps.log?.(`backfilled ${fresh.map((s) => s.name).join(", ")} from block ${cfg.startBlock}`);
  }

  await scanRange(deps, sources, from, head, resolveTime, true);
  // Anything at or above the head + 1 is gone (a chain that shrank, e.g. a dev chain reset).
  deleteEventsFrom(db, head + 1n);
  // A RecoveryInitiated that the re-scan did not find again was reorged out.
  const pruned = pruneReorgedRecoveryAlerts(db, Number(from));
  if (pruned) deps.log?.(`dropped ${pruned} reorged-out recovery alert(s)`);

  if (deps.notify) await pushDeviceAlerts(deps, from, head, resolveTime, deps.notify);

  setSyncedSources(db, sources);
  setLastBlock(db, head);
  try {
    deps.afterSync?.();
  } catch {
    /* best effort */
  }
  return head;
}

const addOwnerEvent = parseAbiItem("event AddOwner(uint256 indexed index, bytes owner)");

/**
 * "A new device or key can now spend your money." AddOwner is emitted by each member's
 * OWN account, so it is read by topic across all addresses; only accounts with
 * a push subscription hear anything (notify drops the rest). Index 0 and the
 * RecoveryModule (an address owner) are account creation, not a new device.
 * Anyone can emit it, in any number: the loop yields to waiting requests, and a
 * range the node refuses (too many results) is halved, down to one block.
 * Best effort: an RPC that refuses even one block never stalls the sync, but the
 * scan stops there, so alerts in that block and just after it can be lost.
 */
async function pushDeviceAlerts(
  deps: SyncDeps,
  from: bigint,
  to: bigint,
  resolveTime: (bn: bigint) => Promise<number>,
  notify: Notifier,
): Promise<void> {
  const { cfg, client } = deps;
  // Older logs are too stale to push anyway (CHAIN_PUSH_MAX_AGE_S, ~1 s blocks).
  const floor = to - BigInt(CHAIN_PUSH_MAX_AGE_S);
  try {
    for (let start = from > floor ? from : floor; start <= to; start += cfg.pageSize + 1n) {
      const end = start + cfg.pageSize > to ? to : start + cfg.pageSize;
      const logs = await splitLogs((r) => client.getLogs({ event: addOwnerEvent, ...r }), start, end);
      for (const [i, l] of logs.entries()) {
        if (i % 100 === 99) await nextTurn();
        const { index, owner } = (l.args ?? {}) as { index?: bigint; owner?: string };
        // 64 bytes = a passkey; 32 = an address (recovery words, hardware wallet).
        if (!index || !owner || l.blockNumber == null) continue;
        if (owner.length === 2 + 64 && owner.toLowerCase().endsWith(cfg.addresses.recoveryModule?.slice(2).toLowerCase() ?? "-"))
          continue;
        if ((await resolveTime(l.blockNumber)) < Math.floor(Date.now() / 1000) - CHAIN_PUSH_MAX_AGE_S) continue;
        notify(l.address, "device-added", undefined, { once: `chain:${l.transactionHash}:${l.logIndex}` });
      }
    }
  } catch (err) {
    deps.log?.(`device-alert scan failed: ${redact((err as Error).message, [cfg.rpcUrl])}`);
  }
}

/** Scan [from, to] for `sources`, page by page, and persist + apply each batch. */
async function scanRange(
  deps: SyncDeps,
  sources: Source[],
  from: bigint,
  to: bigint,
  resolveTime: (bn: bigint) => Promise<number>,
  replace = false,
): Promise<void> {
  const { db, cfg, client } = deps;
  for (let start = from; start <= to; start += cfg.pageSize + 1n) {
    const end = start + cfg.pageSize > to ? to : start + cfg.pageSize;
    const batch: IndexedEvent[] = [];
    for (const src of sources) {
      const logs = src.args
        ? await splitLogs((r) => client.getLogs({ address: src.address, event: src.events[0], args: src.args as never, ...r }), start, end)
        : await splitLogs((r) => client.getLogs({ address: src.address, events: src.events, ...r }), start, end);
      for (const l of logs) {
        if (l.blockNumber == null || l.logIndex == null) continue;
        batch.push({
          contract: src.name,
          event: (l as { eventName?: string }).eventName ?? "Unknown",
          blockNumber: Number(l.blockNumber),
          blockTime: await resolveTime(l.blockNumber),
          logIndex: l.logIndex,
          txHash: l.transactionHash ?? "",
          args: serializeArgs((l as { args?: Record<string, unknown> }).args),
        });
      }
    }
    // No await from here to the end of the page: the replace and the writes are one step.
    if (replace) deleteEventsBetween(db, start, end);
    if (batch.length) {
      upsertEvents(db, batch);
      reconcileSerials(db, batch);
      settleOnRampOrders(db, batch, deps.notify);
      applyEscrowEvents(db, batch);
      recordRecoveryEvents(db, batch);
      if (deps.notify) pushChainEvents(batch, deps.notify);
    }
  }
}

/**
 * Which sources (name:address) the DB holds full history for. null = nothing
 * synced yet (the main scan starts at START_BLOCK anyway). A DB synced before
 * this record existed holds the M1 core sources only ("*core*").
 */
function syncedSources(db: DB): Set<string> | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'sources'").get() as { value: string } | undefined;
  if (row) return new Set(JSON.parse(row.value) as string[]);
  if (!db.prepare("SELECT value FROM meta WHERE key = 'lastBlock'").get()) return null;
  return new Set(["*core*"]);
}

function setSyncedSources(db: DB, sources: Source[]): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('sources', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(JSON.stringify(sources.map(sourceKey)));
}

/**
 * When a NoteReconciled / DoubleSpendConvicted lands on-chain, flip any matching
 * pending serial in the offline-notes feed to "spent".
 */
function reconcileSerials(db: DB, batch: IndexedEvent[]): void {
  for (const e of batch) {
    if (e.contract !== "noteVault") continue;
    if (e.event === "NoteReconciled") {
      markSerialSettled(db, e.args.serial, "reconciled", e.txHash, e.args.amount, e.args.recipient);
    } else if (e.event === "DoubleSpendConvicted") {
      markSerialSettled(db, e.args.serial, "convicted", e.txHash, undefined, e.args.victim);
    }
  }
}

/**
 * Link the on-chain Issued(sarraf, to, amount) event to the off-chain on-ramp
 * order it closes: a FIAT_CLAIMED order whose Sarraf just issued IOU to the
 * customer for the agreed amount advances to SETTLED (fiat-ramp.md §3). The
 * Sarraf's desk "confirm" also settles it; whichever lands first wins and the
 * other is a no-op. The reorg window is re-scanned every poll, so the orders
 * that already carry the transaction are counted: each event settles one order.
 */
function settleOnRampOrders(db: DB, batch: IndexedEvent[], notify?: Notifier): void {
  const now = Math.floor(Date.now() / 1000);
  const seen = new Map<string, number>();
  for (const e of batch) {
    if (e.contract !== "reservePool" || e.event !== "Issued") continue;
    const { sarraf, to, amount } = e.args;
    // One transaction can hold several equal hand-outs: the nth is free while fewer than n orders carry it.
    const key = `${e.txHash}:${sarraf}:${to}:${amount}`;
    const nth = (seen.get(key) ?? 0) + 1;
    seen.set(key, nth);
    if (ordersSettledBy(db, e.txHash, sarraf, to, amount).length >= nth) continue;
    const order = findClaimedOnRampOrder(db, sarraf, to, amount, e.blockTime);
    if (!order) continue;
    const next = applyOrderEvent(order.direction, order.status, "ISSUE_CONFIRMED");
    updateOrder(db, order.id, { status: next, issueTx: e.txHash }, now);
    try {
      notify?.(order.customer, "settled", order.id);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Chain events that concern a person: the desk approved a join (MemberAdded).
 * The reorg window is re-scanned every poll, so each log pushes once (keyed
 * by tx + log index), and only while fresh: a resync does not replay history.
 * Recovery alerts are NOT sent from here: they have their own durable
 * schedule with reminders (recovery-alerts.ts).
 */
export function pushChainEvents(batch: IndexedEvent[], notify: Notifier, nowS = Math.floor(Date.now() / 1000)): void {
  for (const e of batch) {
    if (e.blockTime && e.blockTime < nowS - CHAIN_PUSH_MAX_AGE_S) continue;
    const once = `chain:${e.txHash}:${e.logIndex}`;
    try {
      if (e.contract === "memberRegistry" && e.event === "MemberAdded" && e.args.member)
        notify(e.args.member, "joined", undefined, { once });
    } catch {
      /* best effort */
    }
  }
}

/**
 * Mirror Escrow.sol (fiat-ramp §4) into the off-chain P2P order book. The chain
 * is the source of truth: OrderCreated seeds the row; every later event patches
 * the on-chain-derived columns (status, taker, receipt hash, deadlines, dispute
 * outcome). Off-chain evidence (receipt blob, chat, bank details) is layered on
 * top by the REST routes and never overwritten here.
 */
function applyEscrowEvents(db: DB, batch: IndexedEvent[]): void {
  const now = Math.floor(Date.now() / 1000);
  for (const e of batch) {
    if (e.contract !== "escrow") continue;
    const orderId = e.args.orderId;
    if (orderId === undefined) continue;
    switch (e.event) {
      case "OrderCreated":
        upsertCreatedOrder(
          db,
          {
            orderId,
            maker: e.args.maker,
            arbiter: e.args.arbiter,
            trancheId: e.args.trancheId,
            usdtAmount: e.args.usdtAmount,
            fiat: e.args.fiat,
            fiatAmount: e.args.fiatAmount,
            quoteHash: e.args.quoteHash,
            paymentWindow: Number(e.args.paymentWindow),
            createdBlock: e.blockNumber,
          },
          now,
        );
        break;
      case "OrderFilled":
        patchOrderFromChain(
          db,
          orderId,
          { status: "MATCHED", taker: e.args.taker, paymentDeadline: Number(e.args.paymentDeadline) },
          now,
        );
        break;
      case "FiatClaimed":
        patchOrderFromChain(
          db,
          orderId,
          {
            status: "FIAT_CLAIMED",
            receiptHash: e.args.receiptHash,
            confirmDeadline: Number(e.args.confirmDeadline),
          },
          now,
        );
        break;
      case "OrderSettled":
        patchOrderFromChain(db, orderId, { status: "SETTLED", settleTx: e.txHash }, now);
        break;
      case "OrderRefunded":
        patchOrderFromChain(db, orderId, { status: "REFUNDED", settleTx: e.txHash }, now);
        break;
      case "DisputeRaised":
        patchOrderFromChain(db, orderId, { status: "DISPUTED", disputeBy: e.args.by }, now);
        break;
      case "DisputeResolved": {
        const toTaker = e.args.toTaker === "true";
        patchOrderFromChain(
          db,
          orderId,
          {
            status: statusFromEvent("DisputeResolved", toTaker)!,
            resolvedTo: toTaker ? "taker" : "maker",
            settleTx: e.txHash,
          },
          now,
        );
        break;
      }
    }
  }
}

/** Poll forever, sleeping `pollIntervalMs` between passes. */
export async function runSyncLoop(deps: SyncDeps, signal?: { stopped: boolean }): Promise<void> {
  for (;;) {
    if (signal?.stopped) return;
    try {
      const head = await syncOnce(deps);
      deps.log?.(`synced to block ${head}`);
    } catch (err) {
      // viem errors embed the transport URL, i.e. the paid RPC's API key.
      deps.log?.(`sync error: ${redact((err as Error).message, [deps.cfg.rpcUrl])}`);
    }
    await new Promise((r) => setTimeout(r, deps.cfg.pollIntervalMs));
  }
}
