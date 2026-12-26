"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount, usePublicClient, useReadContract, useWriteContract } from "wagmi";
import type { Hex, PublicClient } from "viem";
import {
  CB_FACTORY_V11_INIT_CODE_HASH,
  getCbFactoryAddress,
  getChainId,
  getCourierRelayAddress,
  iouTokenAbi,
  recoveryModuleAbi,
  ZERO_ADDRESS,
} from "@dovizir/sdk";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { useIouBalance } from "@/lib/hooks/use-iou-balance";
import { onchainSignature, parseNoteInput, type CourierNote } from "./codec";
import { classifyInbox, classifyOutbox, readNoteOnchain, relayAbi, simulateRelay, statusFromError } from "./relay";
import {
  listInbox,
  listOutbox,
  onCourierStoreChange,
  TERMINAL_INBOX,
  updateInbox,
  updateOutbox,
  type InboxItem,
  type OutboxItem,
} from "./store";
import { loadSnapshot, offlineSigner, saveSnapshot, setOptedIn, isOptedInCached } from "./offline";
import type { VerifyContext } from "./verify";
import { guardAbi, kycAbi, registryAbi } from "@/lib/v1d/abi";
import { loadPayeeProfile, savePayeeProfile, type KycTier, type PayeeProfile } from "./limits";

function useIouBalanceFresh() {
  const b = useIouBalance();
  // RAW chain balances: the offline snapshot subtracts pending notes itself.
  return { byTranche: b.onchain, isSuccess: b.isSuccess, isFetching: b.isLoading };
}

export function useCourierConfig() {
  return useMemo(() => {
    const relay = getCourierRelayAddress();
    return {
      relay,
      chainId: getChainId(),
      factory: getCbFactoryAddress(),
      deployed: relay !== ZERO_ADDRESS,
    };
  }, []);
}

export function verifyContext(cfg: ReturnType<typeof useCourierConfig>): VerifyContext {
  return {
    chainId: cfg.chainId,
    relay: cfg.relay,
    factory: cfg.factory,
    factoryInitCodeHash: CB_FACTORY_V11_INIT_CODE_HASH,
    now: Date.now() / 1000,
  };
}

export function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** The account this phone pays/receives as — known offline (no RPC). */
export function useMe(): Hex | undefined {
  const { address } = useAccount();
  return useMemo(() => address ?? offlineSigner()?.address, [address]);
}

export function useCourierStore() {
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      Promise.all([listInbox(), listOutbox()])
        .then(([i, o]) => {
          if (live) {
            setInbox(i);
            setOutbox(o);
          }
        })
        .catch(() => {});
    load();
    const off = onCourierStoreChange(load);
    return () => {
      live = false;
      off();
    };
  }, []);
  return { inbox, outbox };
}

/** While online: keep the offline balance snapshot and the opt-in flag fresh. */
export function useOfflineSync() {
  const { address } = useAccount();
  const cfg = useCourierConfig();
  const { addresses } = useAddresses();
  const { byTranche, isSuccess, isFetching } = useIouBalanceFresh();
  const optIn = useReadContract({
    address: addresses.iouToken,
    abi: iouTokenAbi,
    functionName: "isApprovedForAll",
    args: address ? [address, cfg.relay] : undefined,
    query: { enabled: !!address && cfg.deployed, refetchInterval: 15_000 },
  });
  useEffect(() => {
    // Only a successful read may replace the snapshot: offline, the query
    // errors with an empty list, which must never wipe the last known balance.
    if (!address || !isSuccess || isFetching) return;
    saveSnapshot({
      account: address,
      at: Date.now(),
      tranches: byTranche.map((t) => ({ id: t.id.toString(), balance: t.balance.toString() })),
    });
  }, [address, byTranche, isSuccess, isFetching]);
  useEffect(() => {
    if (address && typeof optIn.data === "boolean") setOptedIn(address, optIn.data);
  }, [address, optIn.data]);
  usePayeeProfileSync();
  const me = useMe();
  return {
    optedIn: typeof optIn.data === "boolean" ? optIn.data : isOptedInCached(me),
    refetchOptIn: optIn.refetch,
    snapshot: loadSnapshot(me),
  };
}

const PROFILE_EVENT = "dovizir:courier-payee";

/**
 * While online: cache what the offline exposure limits need about THIS
 * account (limits.ts): KYC tier, wallet cap, certified-sarraf flag and the raw
 * on-chain total. A failed read never overwrites a good cache; a contract that
 * is not deployed leaves its field at the conservative default.
 */
function usePayeeProfileSync() {
  const { address } = useAccount();
  const { addresses, v1 } = useAddresses();
  const zero = (a: Hex) => a === ZERO_ADDRESS;
  const opts = (on: boolean) => ({ enabled: !!address && on, refetchInterval: 60_000 });
  const tier = useReadContract({
    address: v1.kycRegistry,
    abi: kycAbi,
    functionName: "tierOf",
    args: address ? [address] : undefined,
    query: opts(!zero(v1.kycRegistry)),
  });
  const cap = useReadContract({
    address: v1.protocolGuard,
    abi: guardAbi,
    functionName: "walletCapOf",
    args: address ? [address] : undefined,
    query: opts(!zero(v1.protocolGuard)),
  });
  const sarraf = useReadContract({
    address: addresses.sarrafRegistry,
    abi: registryAbi,
    functionName: "isCertified",
    args: address ? [address] : undefined,
    query: opts(!zero(addresses.sarrafRegistry)),
  });
  const total = useReadContract({
    address: addresses.iouToken,
    abi: iouTokenAbi,
    functionName: "totalBalanceOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && !zero(addresses.iouToken), refetchInterval: 15_000 },
  });
  const words = useReadContract({
    address: addresses.recoveryModule,
    abi: recoveryModuleAbi,
    functionName: "hasRecoveryWords",
    args: address ? [address] : undefined,
    query: { enabled: !!address && !zero(addresses.recoveryModule), refetchInterval: 15_000 },
  });
  useEffect(() => {
    if (!address) return;
    // Nothing read yet (offline): keep the cache as it is.
    if (!tier.isSuccess && !cap.isSuccess && !total.isSuccess) return;
    const prev = loadPayeeProfile(address);
    const t = tier.isSuccess ? Number(tier.data) : prev?.tier ?? 0;
    const next: PayeeProfile = {
      account: address,
      tier: (t === 1 || t === 2 ? t : 0) as KycTier,
      walletCap: cap.isSuccess ? (cap.data as bigint) : prev?.walletCap,
      sarraf: sarraf.isSuccess ? !!sarraf.data : prev?.sarraf,
      hasWords: words.isSuccess ? !!words.data : prev?.hasWords,
      balance: total.isSuccess ? (total.data as bigint) : prev?.balance,
      at: Date.now(),
    };
    savePayeeProfile(next);
    window.dispatchEvent(new Event(PROFILE_EVENT));
  }, [address, tier.isSuccess, tier.data, cap.isSuccess, cap.data, sarraf.isSuccess, sarraf.data, total.isSuccess, total.data, words.isSuccess, words.data]);
}

/** The cached payee profile of `me` (offline-safe), re-read when the sync writes it. */
export function usePayeeProfile(me: Hex | undefined): PayeeProfile | null {
  const [p, setP] = useState<PayeeProfile | null>(() => loadPayeeProfile(me));
  useEffect(() => {
    const load = () => setP(loadPayeeProfile(me));
    load();
    window.addEventListener(PROFILE_EVENT, load);
    window.addEventListener("storage", load);
    return () => {
      window.removeEventListener(PROFILE_EVENT, load);
      window.removeEventListener("storage", load);
    };
  }, [me]);
  return p;
}

/** Re-renders every `ms` so time-based allowances (expiry) stay current. */
export function useNowS(ms = 30_000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Module-wide: shared by every mounted copy of useCourierSettlement. */
const settlementLock = { current: false };

/**
 * The module lock covers one tab; two tabs (or an installed PWA next to a
 * browser tab) share IndexedDB and would both relay one note, the loser
 * reverting at our cost. Web Locks spans them: a round that finds the lock
 * held is skipped (the other tab is settling). verify #93, A4.
 */
async function acrossTabs(fn: () => Promise<void>) {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return fn();
  await locks.request("dovizir-courier-settlement", { ifAvailable: true }, async (lock) => {
    if (lock) await fn();
  });
}

/**
 * The settlement loop. Whenever online: re-check every unsettled note this
 * phone holds (received or signed) and relay the received ones that are
 * ready. Runs on mount, on reconnect, and every 20 s.
 */
export function useCourierSettlement() {
  const online = useOnline();
  const { address, isConnected } = useAccount();
  const client = usePublicClient() as PublicClient | undefined;
  const cfg = useCourierConfig();
  const { writeContractAsync } = useWriteContract();
  // One settlement loop per page: the hook is mounted in the background AND on
  // the courier screens, and per-mount locks let two copies relay one note.
  const busy = settlementLock;
  const [tick, setTick] = useState(0);

  const run = useCallback(
    async (force?: string) => {
      if (busy.current || !online || !client || !cfg.deployed) return;
      busy.current = true;
      try {
        await acrossTabs(async () => {
          const now = Math.floor(Date.now() / 1000);
          for (const item of await listInbox()) {
            // "relaying" is re-read too: the loop lock below is module-wide, so a
            // "relaying" note seen here is one whose tab died mid-relay.
            if (TERMINAL_INBOX.includes(item.status)) continue;
            let note: CourierNote;
            try {
              note = parseNoteInput(item.note);
            } catch {
              await updateInbox(item.key, { status: "invalid" });
              continue;
            }
            const chain = await readNoteOnchain(client, note).catch(() => null);
            if (!chain) continue;
            const c = classifyInbox({ ...chain, now, validAfter: note.auth.validAfter, validBefore: note.auth.validBefore });
            const mine = !!address && note.auth.to.toLowerCase() === address.toLowerCase();
            if (c !== "ready") {
              if (c !== item.status) await updateInbox(item.key, { status: c });
              continue;
            }
            // Only the payee relays through OUR sponsorship (the paymaster
            // requires sender == payee); a note for someone else waits for them.
            if (!mine || !isConnected) {
              if (item.status !== "pending") await updateInbox(item.key, { status: "pending" });
              continue;
            }
            if (force && force !== item.key && item.status === "error") continue;
            // Dry-run first (free): never send a sponsored op that is bound to
            // revert (bad signature, pause), verify #93 A1.
            const doomed = await simulateRelay(client, note, onchainSignature(note, cfg.factory), note.auth.to);
            if (doomed) {
              if (doomed !== item.status) await updateInbox(item.key, { status: doomed });
              continue;
            }
            await updateInbox(item.key, { status: "relaying" });
            try {
              const tx = await writeContractAsync({
                address: note.relay,
                abi: relayAbi,
                functionName: "relay",
                // abitype resolves this struct to `never` under the repo's TS setup; the
                // shape is pinned by relayAbi + the fork fixture test.
                args: [note.auth as never, onchainSignature(note, cfg.factory)],
              });
              // A returned hash is NOT settlement: the userop is included even
              // when relay() reverts inside it (the double-spend loser, a cap, a
              // forged signature), and the EOA path returns before mining. Only
              // the chain's stateOf == relayed means the payee was paid.
              await client.waitForTransactionReceipt({ hash: tx });
              const after = await readNoteOnchain(client, note).catch(() => null);
              await updateInbox(
                item.key,
                after?.state === "relayed" ? { status: "settled", txHash: tx } : { status: "error" },
              );
            } catch (e) {
              await updateInbox(item.key, { status: statusFromError(e) });
            }
          }
          for (const o of await listOutbox()) {
            if (o.status !== "pending") continue;
            let note: CourierNote;
            try {
              note = parseNoteInput(o.note);
            } catch {
              continue;
            }
            const chain = await readNoteOnchain(client, note).catch(() => null);
            if (!chain) continue;
            const s = classifyOutbox({ state: chain.state, now, validBefore: note.auth.validBefore });
            if (s !== o.status) await updateOutbox(o.key, { status: s });
          }
        });
      } finally {
        busy.current = false;
      }
    },
    [online, client, cfg.deployed, cfg.factory, address, isConnected, writeContractAsync],
  );

  useEffect(() => {
    run();
  }, [run, tick]);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 20_000);
    return () => clearInterval(t);
  }, []);
  return { online, settleNow: run };
}
