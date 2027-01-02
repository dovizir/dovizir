/**
 * Dovizir indexer REST API (Fastify). Boots the SQLite store, kicks off the
 * background event-sync loop, and serves derived state for the Sarraf desk.
 *
 * Endpoints:
 *   GET  /health                 liveness + sync cursor
 *   GET  /stats                  network totals
 *   GET  /snapshot               stats + every sarraf book (member lists: own / maintainer)
 *   GET  /sarraf/:addr           coverage + cert + computed credit + pnl (members: own / maintainer)
 *   *    /directory/*            handles, pay tokens, phone/email (directory-routes.ts)
 *   POST /pay/seal               a sealed payment; the keeper opens it once paid (sealed-pay.ts)
 *   GET  /sarraf/:addr/pnl       act-2 yardstick P&L only
 *   GET  /sarraf/:addr/activity  desk ledger (read session: the sarraf / maintainer)
 *   GET  /member/:addr           balance, sponsor, tx history (read session: self / home sarraf / maintainer)
 *   GET  /member/:addr/activity  recent IOU transfers (same rule; private-reads.ts)
 *   GET|POST /serials...         offline notes; off unless INDEXER_ENABLE_NOTES=1
 *   GET  /recovery/history/:addr did the account ever set/clear a recoverer
 *   GET  /admin/sarrafs          maintainer console: every sarraf + stored profile
 *   POST /admin/sarraf-profile   maintainer-signed name / logo / listed
 *   GET  /admin/ops              maintainer read session: recoveries, gas, payouts, protocol
 *   POST /pledges, GET|DELETE /admin/pledges   donor register (FEATURE_DONOR_PLEDGES)
 *   POST /sarraf-requests, * /admin/sarraf-requests   "my sarraf does not use Dovizir" form (sarraf-requests.ts)
 *   POST /members/shop           desk-signed shop mark;  GET /members/:addr/shop
 *   GET  /push/key, POST|DELETE /push/subscribe   web push (push.ts; best effort)
 *   *    /maintainer/decisions…    the maintainer app's decisions (maintainer-routes.ts)
 *   *    /toman/*, POST /admin/toman-settings   toman through representatives (toman-routes.ts)
 */
import { dirname, join } from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import { addressesConfigured, loadConfig, makeClient } from "./config.js";
import {
  eventCount,
  getLastBlock,
  openDb,
} from "./db.js";
import { allEvents } from "./db.js";
import { insuranceView } from "./insurance.js";
import { registerSerialRoutes } from "./serials-routes.js";
import { registerRecoveryHistory } from "./recovery-history.js";
import { registerPrivateReads } from "./private-reads.js";
import { certStatus, certifiedSarrafs, everCertified, newSarrafOf, sponsorOf } from "./derive.js";
import { loadProfiles, profileFor } from "./profiles.js";
import { handleOfAccount, initDirectorySchema } from "./directory.js";
import { registerDirectoryRoutes } from "./directory-routes.js";
import { partyOf } from "./labels.js";
import { buildSources, runSyncLoop } from "./sync.js";
import { knownSarrafs, membersOf, networkStats, sarrafPnl } from "./derive.js";
import { initRampSchema } from "./ramp-store.js";
import { initP2pSchema } from "./p2p-store.js";
import { registerTradeRoutes } from "./trade-routes.js";
import { findTransfers } from "./activity.js";
import { initMembersSchema, purgeJoinRequests, registerMembersRoutes } from "./members.js";
import { registerAdminRoutes } from "./admin-routes.js";
import { registerShopRoutes } from "./shop.js";
import { mountPledges } from "./pledges.js";
import { mountSarrafRequests, openSarrafRequestsDb } from "./sarraf-requests.js";
import { businessChanges, registerBusinessDetails } from "./business-details.js";
import { registerOpsRoutes } from "./ops.js";
import { initSealedPaySchema, openerCheck, SealKeeper } from "./sealed-pay.js";
import { viemSealChain } from "./sealed-pay-chain.js";
import { redactErrorReplies, redactProcessOutput } from "./redact.js";
import { paymasterViews, entryPointViews, issuanceViews } from "./ops-abi.js";
import { parseAbi, parseEventLogs } from "viem";
import {
  createPushService,
  initPushSchema,
  loadOrCreateVapid,
  parseHostList,
  registerPushRoutes,
  webPushSender,
  type Notifier,
  type PushService,
} from "./push.js";
import { mountMaintainer, optional, type GasSource } from "./maintainer.js";
import { viemMaintainerChain, viemRefusalChain } from "./maintainer-chain.js";
import { collectorFrom } from "./maintainer-routes.js";
import { dailyHour } from "./maintainer-alerts.js";
import type { FindSuspicious } from "./maintainer-suspicious.js";
import { createRecoveryAlerter, initRecoveryAlertSchema } from "./recovery-alerts.js";
import { createCodeSender } from "./code-sender.js";
import { registerRecoveryRoutes, type ModuleRequest } from "./recovery-routes.js";
import { verifierOf } from "./auth.js";
import { recoveryModuleAbi, shopEscrowAbi } from "@dovizir/sdk";
import { registerTomanRoutes } from "./toman-routes.js";
import { loadDataKey } from "./toman-crypto.js";
import { keeperStore, keeperTick, viemEscrowChain, viemKeeperChain, watchDeal } from "./toman-escrow-chain.js";
import { viemDisputeChain } from "./toman-disputes.js";
import { viemAnswerChain } from "./toman-answers.js";
import { createWalletClient, defineChain, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const guardAbi = parseAbi(["function maintainer() view returns (address)"]);
const memberRegistryAbi = parseAbi([
  "function sarrafOf(address member) view returns (address)",
  "function kycLevelOf(address member) view returns (uint8)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const iouTransferAbi = parseAbi([
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte hex address");

async function main() {
  const cfg = await loadConfig();
  const db = openDb(cfg.dbPath);
  initRampSchema(db);
  initP2pSchema(db);
  initMembersSchema(db);
  initPushSchema(db);
  initRecoveryAlertSchema(db);

  // Web push. Keys live in the indexer's secrets file (PUSH_SECRETS_FILE, the
  // stack scripts point it at indexer-secrets.env / qa secrets.env) and are
  // generated there on first start. Unset = push off; the app works without it.
  let notify: Notifier | undefined;
  let pushService: PushService | undefined;
  let recoveryTick: (() => void) | undefined;
  let vapidPublic: string | null = null;
  const vapidFile = process.env.PUSH_SECRETS_FILE;
  if (vapidFile) {
    try {
      const vapid = loadOrCreateVapid(vapidFile);
      vapidPublic = vapid.publicKey;
      const push = createPushService({
        db,
        sender: webPushSender(vapid, process.env.VAPID_SUBJECT ?? "https://dovizir.com"),
        log: (m) => console.log(`[push] ${m}`),
      });
      notify = push.notify;
      pushService = push;
      // Recovery alerts: durable schedule in sqlite, ticked after each sync pass
      // and every minute (so reminders still go out while the RPC is down).
      const alerter = createRecoveryAlerter({ db, push, log: (m) => console.log(`[push] ${m}`) });
      recoveryTick = () => void alerter.tick();
      setInterval(recoveryTick, 60_000).unref();
    } catch (e) {
      console.warn(`[push] disabled: ${(e as Error).message}`);
    }
  } else {
    console.log("[push] off: set PUSH_SECRETS_FILE to enable web push");
  }
  // req.ip feeds the per-IP limits (session minting, directory lookups).
  // Default: believe X-Forwarded-For only from a loopback peer (the local
  // Caddy in front of us); a direct caller cannot spoof it. Override with
  // INDEXER_TRUST_PROXY (proxy-addr syntax: IPs/CIDRs, or a hop count).
  const trustEnv = process.env.INDEXER_TRUST_PROXY;
  const trustProxy = trustEnv === undefined ? "loopback" : /^\d+$/.test(trustEnv) ? Number(trustEnv) : trustEnv;
  const app = Fastify({ logger: false, bodyLimit: 12 * 1024 * 1024, trustProxy });
  redactErrorReplies(app);
  await app.register(cors, { origin: true });

  const configured = addressesConfigured(cfg);
  const stop = { stopped: false };
  let afterRecovery: (() => void) | undefined;
  let afterMaintainer: (() => void) | undefined;
  if (configured) {
    const client = makeClient(cfg.rpcUrl);
    const sources = buildSources(cfg);
    void runSyncLoop({ db, cfg, client, sources, notify, afterSync: () => {
      recoveryTick?.();
      afterRecovery?.();
      afterMaintainer?.();
    }, log: (m) => console.log(`[sync] ${m}`) }, stop);
  } else {
    console.warn(
      "[indexer] contract addresses unset — API serving empty state. " +
        "Run Deploy.s.sol and point DEPLOYMENTS_DIR/CHAIN_ID at it.",
    );
  }

  const now = () => Math.floor(Date.now() / 1000);
  // Keys contact hashes; lives only in the environment.
  const pepper = process.env.DIRECTORY_PEPPER ?? "";
  const profilesPath = process.env.SARRAF_PROFILES_PATH ?? "./sarraf-profiles.json";
  const chainClient = makeClient(cfg.rpcUrl);

  app.get("/health", async () => ({
    ok: true,
    chainId: cfg.chainId,
    configured,
    lastSyncedBlock: getLastBlock(db, cfg.startBlock).toString(),
    events: eventCount(db),
  }));

  app.get("/stats", async () => networkStats(allEvents(db), Math.floor(Date.now() / 1000)));

  app.get("/sarraf/:addr/pnl", async (req, reply) => {
    const parsed = addr.safeParse((req.params as { addr: string }).addr);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    return sarrafPnl(allEvents(db), parsed.data);
  });

  app.get("/sarraf/:addr/insurance", async (req, reply) => {
    const parsed = addr.safeParse((req.params as { addr: string }).addr);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    return insuranceView(allEvents(db), parsed.data);
  });

  // Public branding (name/logo) — served only while the chain says certified,
  // so file-listing alone never brands our surfaces (phishing gate). Re-read
  // per request: the file is tiny and maintainer edits apply immediately.
  app.get("/sarraf/:addr/profile", async (req, reply) => {
    const parsed = addr.safeParse((req.params as { addr: string }).addr);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const profiles = loadProfiles(profilesPath);
    return { profile: profileFor(profiles, parsed.data, certStatus(allEvents(db), parsed.data)) };
  });

  // Audit D-B: certified desks (public chain data + listed name), for the
  // member migrate picker when the member's own sarraf is decertified.
  app.get("/sarrafs/certified", async () => {
    const profiles = loadProfiles(profilesPath);
    return {
      sarrafs: certifiedSarrafs(allEvents(db)).map((address) => ({
        address,
        name: profiles[address]?.name ?? null,
      })),
    };
  });

  // Fiat-ramp product layer: rates, RFQ, on/off-ramp orders + receipt evidence.
  // The chain client lets smart-account (passkey) sarrafs sign rates/quotes.
  // P2P escrow (fiat-ramp §4) is cut from v1: its routes are not served
  // unless INDEXER_ENABLE_P2P=1 (dev only; they trust an unsigned `?as=`).
  // Certification comes from the synced SarrafRegistry events (same source
  // as /sarraf/:addr). One event scan serves a burst of checks (GET /rates).
  let certCache: { at: number; events: ReturnType<typeof allEvents> } | null = null;
  const recentEvents = () => {
    const t = Date.now();
    if (!certCache || t - certCache.at > 2000) certCache = { at: t, events: allEvents(db) };
    return certCache.events;
  };
  const isCertified = (sarraf: string) => certStatus(recentEvents(), sarraf);
  // Off-ramp IOU reports: the receipt must show a successful IOU transfer of
  // the order amount from the customer to the sarraf (TransferSingle/Batch
  // logs of OUR IouToken; the tx sender may be a bundler for smart accounts),
  // mined no earlier than `since`: an older transfer paid for something else.
  const verifyIouTransfer = async (q: { txHash: string; from: string; to: string; amount: bigint; since: number; notAfter?: number }) => {
    const iou = cfg.addresses.iouToken.toLowerCase();
    if (iou === ZERO) return "IOU token not configured";
    let rc, block;
    try {
      rc = await chainClient.waitForTransactionReceipt({ hash: q.txHash as `0x${string}`, timeout: 20_000 });
      block = await chainClient.getBlock({ blockNumber: rc.blockNumber });
    } catch {
      return "transaction not found on-chain (yet)";
    }
    if (rc.status !== "success") return "transaction failed on-chain";
    if (Number(block.timestamp) < q.since) return "that transfer is older than the order";
    if (q.notAfter !== undefined && Number(block.timestamp) > q.notAfter) return "the hawala was sent after the time for this price was over";
    const logs = parseEventLogs({ abi: iouTransferAbi, logs: rc.logs.filter((l) => l.address.toLowerCase() === iou) });
    let moved = 0n;
    for (const l of logs) {
      if (l.args.from.toLowerCase() !== q.from || l.args.to.toLowerCase() !== q.to) continue;
      moved += l.eventName === "TransferSingle" ? l.args.value : l.args.values.reduce((a, b) => a + b, 0n);
    }
    return moved >= q.amount ? null : "no IOU transfer of the order amount from the customer to the sarraf in that transaction";
  };
  // Every signed domain is pinned to this deployment's ProtocolGuard.
  if (cfg.protocolGuard === ZERO)
    console.warn("[indexer] PROTOCOL_GUARD_ADDRESS unset: signed writes only verify against the zero guard");
  const { reader } = registerTradeRoutes(app, {
    db,
    chainId: cfg.chainId,
    guard: cfg.protocolGuard,
    chain: chainClient,
    isCertified,
    verifyIouTransfer,
    findIouTransfers: (q) => findTransfers(db, q),
    p2p: process.env.INDEXER_ENABLE_P2P === "1",
    notify,
  });
  const sarrafOf = async (account: string): Promise<string> =>
    chainClient.readContract({
      address: cfg.addresses.memberRegistry,
      abi: memberRegistryAbi,
      functionName: "sarrafOf",
      args: [account as `0x${string}`],
    });
  registerPushRoutes(app, {
    db,
    reader,
    publicKey: vapidPublic,
    hosts: parseHostList(process.env.PUSH_ENDPOINT_HOSTS),
  });
  registerMembersRoutes(app, {
    db,
    notify,
    reader,
    maintainer: () => maintainer(),
    chainId: cfg.chainId,
    guard: cfg.protocolGuard,
    chain: chainClient,
    sarrafOf: async (member) => {
      if (cfg.addresses.memberRegistry === ZERO) return null;
      return chainClient.readContract({
        address: cfg.addresses.memberRegistry,
        abi: memberRegistryAbi,
        functionName: "sarrafOf",
        args: [member as `0x${string}`],
      });
    },
    kycLevelOf: (member) =>
      chainClient.readContract({
        address: cfg.addresses.memberRegistry,
        abi: memberRegistryAbi,
        functionName: "kycLevelOf",
        args: [member as `0x${string}`],
      }),
  });

  // Maintainer console. maintainer() is immutable on ProtocolGuard, so the
  // first successful read is cached; failures are retried on the next call.
  let maintainerCache: string | null = null;
  const maintainer = async () => {
    if (maintainerCache) return maintainerCache;
    if (cfg.protocolGuard === ZERO) return null;
    const m = await chainClient.readContract({ address: cfg.protocolGuard, abi: guardAbi, functionName: "maintainer" });
    if (m.toLowerCase() === ZERO) return null;
    maintainerCache = m;
    return m;
  };
  registerAdminRoutes(app, {
    db,
    chainId: cfg.chainId,
    chain: chainClient,
    profilesPath,
    guard: cfg.protocolGuard,
    maintainer,
    reader,
  });

  // Per-person history and member lists (private-reads.ts).
  const isSarraf = (account: string) =>
    isCertified(account) || membersOf(recentEvents(), account).length > 0;
  const sarrafName = (sarraf: string) =>
    profileFor(loadProfiles(profilesPath), sarraf, isCertified(sarraf))?.name ?? null;
  initDirectorySchema(db);
  const labels = { db, isSarraf, sarrafName };
  registerPrivateReads(app, { db, reader, maintainer, isSarraf, partyOf: (a) => partyOf(labels, a) });

  // Sealed payments (sealed-pay.ts). SEAL_OPENER_KEY owns the account that
  // opens them, through BUNDLER_URL; the payer's sarraf pays its gas. Without
  // all three, or while the contract names another opener, no seal is handed
  // out: a payment nobody opens only comes back.
  const openerKey = process.env.SEAL_OPENER_KEY?.trim();
  const bundlerUrl = process.env.BUNDLER_URL?.trim();
  let sealsReady: (() => Promise<boolean>) | null = null;
  if (cfg.addresses.sealedPay !== ZERO && bundlerUrl && openerKey && /^0x[0-9a-fA-F]{64}$/.test(openerKey)) {
    const sealChain = viemSealChain({
      client: chainClient,
      chainId: cfg.chainId,
      sealedPay: cfg.addresses.sealedPay,
      iou: cfg.addresses.iouToken,
      paymaster: cfg.addresses.paymaster,
      bundlerUrl,
      key: openerKey as `0x${string}`,
    });
    initSealedPaySchema(db);
    const keeper = new SealKeeper({ db, chain: sealChain, log: (m) => console.log(m) });
    setInterval(() => void keeper.tick(), 1_000).unref();
    sealsReady = openerCheck(() => sealChain.openers(), { log: (m) => console.log(m) });
    void sealsReady();
  } else {
    console.warn("[sealed-pay] off: needs SEALED_PAY_ADDRESS, BUNDLER_URL and SEAL_OPENER_KEY (members then cannot pay each other)");
  }

  // Handles, pay tokens and phone/email, all off chain (directory-routes.ts).
  // No DIRECTORY_PEPPER: no contacts (never a hardcoded
  // default, which would make hashes crackable).
  if (!pepper) console.warn("[indexer] DIRECTORY_PEPPER unset: phone/email lookup is off");
  registerDirectoryRoutes(app, {
    db,
    chainId: cfg.chainId,
    guard: cfg.protocolGuard,
    chain: chainClient,
    reader,
    sarrafOf,
    isSarraf,
    isCertified,
    everCertified: (sarraf) => everCertified(recentEvents(), sarraf),
    maintainer,
    sarrafName,
    sarrafs: () => [...knownSarrafs(allEvents(db)), ...Object.keys(loadProfiles(profilesPath))],
    pepper,
    adminToken: process.env.DIRECTORY_ADMIN_TOKEN,
    sealed: sealsReady ? { contract: cfg.addresses.sealedPay, ready: sealsReady } : null,
    shopInfo: async (account) => {
      if (cfg.addresses.shopEscrow === ZERO) return null;
      const shop = { address: cfg.addresses.shopEscrow, abi: shopEscrowAbi, args: [account as `0x${string}`] } as const;
      const [open, record] = await Promise.all([
        chainClient.readContract({ ...shop, functionName: "isOpen" }),
        chainClient.readContract({ ...shop, functionName: "shops" }),
      ]);
      return { open, shipDays: Number(record[1]) };
    },
  });

  // Operations dashboard: maintainer read session only (ops.ts).
  const A = cfg.addresses;
  registerOpsRoutes(app, {
    db,
    chainId: cfg.chainId,
    startBlock: cfg.startBlock,
    profilesPath,
    reader,
    maintainer,
    addresses: {
      paymaster: A.paymaster,
      entryPoint: A.entryPoint,
      recoveryModule: A.recoveryModule,
      executor: cfg.bundlerExecutor,
      utility: cfg.bundlerUtility,
    },
    chain: {
      head: () => chainClient.getBlockNumber(),
      headTime: async () => Number((await chainClient.getBlock({ blockTag: "latest" })).timestamp),
      issuance: async () => {
        const costs = { address: A.costTreasury, abi: issuanceViews } as const;
        const [rateBps, treasuryBalance, gasCredit, claimsDue, approvedLastYear, totalPaidForCosts, totalDonated, totalToCharity, totalSacrificed, redeemFeeBps, totalRedeemFees] =
          await Promise.all([
            chainClient.readContract({ address: cfg.protocolGuard, abi: issuanceViews, functionName: "issuanceFeeBps" }),
            chainClient.readContract({ ...costs, functionName: "funds" }),
            chainClient.readContract({ ...costs, functionName: "totalGasCredit" }),
            chainClient.readContract({ ...costs, functionName: "claimsDue" }),
            chainClient.readContract({ ...costs, functionName: "approvedLastYear" }),
            chainClient.readContract({ ...costs, functionName: "totalPaidForCosts" }),
            chainClient.readContract({ ...costs, functionName: "totalDonated" }),
            chainClient.readContract({ ...costs, functionName: "totalToCharity" }),
            chainClient.readContract({ ...costs, functionName: "totalSacrificed" }),
            chainClient.readContract({ address: cfg.protocolGuard, abi: issuanceViews, functionName: "redeemFeeBps" }),
            chainClient.readContract({ ...costs, functionName: "totalRedeemFees" }),
          ]);
        return {
          rateBps: Number(rateBps),
          treasuryBalance,
          gasCredit,
          claimsDue,
          approvedLastYear,
          totalPaidForCosts,
          totalDonated,
          totalToCharity,
          totalSacrificed,
          redeemFeeBps: Number(redeemFeeBps),
          totalRedeemFees,
        };
      },
      paymasterInfo: async () => {
        const i = await chainClient.readContract({ address: A.entryPoint, abi: entryPointViews, functionName: "getDepositInfo", args: [A.paymaster] });
        const fund = await chainClient.readContract({ address: A.paymaster, abi: paymasterViews, functionName: "maintainerFund" });
        return { deposit: fund, staked: i.staked, stake: i.stake, unstakeDelaySec: Number(i.unstakeDelaySec), withdrawTime: Number(i.withdrawTime) };
      },
      balance: (a) => chainClient.getBalance({ address: a as `0x${string}` }),
    },
  });

  // Toman through representatives: checked names, representatives, the
  // co-signed ledger (toman-routes.ts). Names and cards need TOMAN_DATA_KEY
  // (32 bytes, hex or base64, from the secrets file): without it they are
  // refused, never stored in plain text.
  const tomanKey = loadDataKey(process.env);
  if (!tomanKey) console.warn("[indexer] TOMAN_DATA_KEY unset or not 32 bytes: checked names and shared cards are off");
  // Flow 1 sales read TomanEscrow; without its address they are refused.
  const tomanEscrow = cfg.tomanEscrow !== ZERO ? viemEscrowChain(chainClient, cfg.tomanEscrow, cfg.addresses.iouToken) : null;
  if (!tomanEscrow) console.warn("[indexer] TOMAN_ESCROW_ADDRESS unset: toman sales are off");
  // The toman keeper (toman-escrow-chain.ts): draws judges, settles timeouts, pays out, and sends a
  // receiver's signed "not received". Its OWN key, TOMAN_KEEPER_KEY (an EOA holding a little gas coin);
  // unset or malformed = off, never another key.
  const keeperKey = process.env.TOMAN_KEEPER_KEY?.trim();
  const keeperAccount = tomanEscrow && keeperKey && /^0x[0-9a-fA-F]{64}$/.test(keeperKey) ? privateKeyToAccount(keeperKey as `0x${string}`) : null;
  const keeperChain = keeperAccount
    ? viemKeeperChain(
        chainClient,
        createWalletClient({
          account: keeperAccount,
          chain: defineChain({ id: cfg.chainId, name: `chain-${cfg.chainId}`, nativeCurrency: { name: "gas", symbol: "GAS", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } }),
          transport: http(cfg.rpcUrl),
        }),
        cfg.tomanEscrow,
      )
    : null;
  const watched = keeperChain ? keeperStore(db) : null;
  const toman = registerTomanRoutes(app, {
    db,
    chainId: cfg.chainId,
    guard: cfg.protocolGuard,
    chain: chainClient,
    key: tomanKey,
    escrow: tomanEscrow,
    disputes: tomanEscrow ? viemDisputeChain(chainClient, cfg.tomanEscrow, cfg.chainId) : null,
    answers: tomanEscrow ? viemAnswerChain(chainClient, cfg.tomanEscrow, cfg.addresses.iouToken) : null,
    notify,
    relay: keeperChain?.relayNotReceived ?? null,
    onLinked: watched ? (dealId, parts) => watchDeal(watched, dealId, parts) : undefined,
    floatScanFrom: BigInt(cfg.startBlock),
    reader,
    maintainer,
    homeOf: (account) => sponsorOf(recentEvents(), account),
    isSarraf,
    isCertified,
    sarrafName,
    handleOf: (account) => handleOfAccount(db, account),
  });
  // Names typed in join requests go as soon as the sarraf answered, or after 30 days.
  setInterval(() => {
    try {
      purgeJoinRequests(db, Math.floor(Date.now() / 1000));
    } catch (e) {
      console.log(`[members] purge: ${(e as Error).name}`);
    }
  }, 60_000).unref();
  setInterval(() => {
    try {
      toman.purge();
    } catch (e) {
      console.log(`[toman] purge: ${(e as Error).name}`);
    }
  }, 3_600_000).unref();
  // Sales follow the escrow even when no party's app asks (a keeper's settle, a confirm from another device).
  if (tomanEscrow) {
    let syncing = false;
    setInterval(() => {
      if (syncing) return;
      syncing = true;
      void toman
        .syncSales()
        .then(() => toman.syncDisputes())
        .then(() => toman.syncAnswers())
        .finally(() => (syncing = false));
    }, 10_000).unref();
  }
  if (keeperChain && keeperAccount && watched) {
    const kdeps = {
      chain: keeperChain,
      store: watched,
      startBlock: cfg.startBlock,
      onMoved: (dealId: bigint) => void toman.syncSales(dealId).then(() => toman.syncDisputes(dealId)),
      known: (dealId: bigint) => toman.knownDeal(dealId),
      log: (m: string) => console.log(m),
    };
    let busy = false;
    setInterval(() => {
      if (busy) return;
      busy = true;
      keeperTick(kdeps)
        .catch((e) => console.log(`[toman-keeper] ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`))
        .finally(() => (busy = false));
    }, 5_000).unref();
    console.log(`[toman-keeper] on, sending from ${keeperAccount.address}`);
  } else if (tomanEscrow) {
    console.warn("[toman-keeper] off: TOMAN_KEEPER_KEY unset or malformed (nobody then releases after the receiver's 3 silent days, draws the judges or relays a signed \"not received\" unless a party does)");
  }

  // Online shopping escrow: orders and their private texts (shop.ts).
  registerShopRoutes(app, {
    db,
    reader,
    maintainer,
    canJudge: (sarraf) => isCertified(sarraf),
    chainNow: async () => Number((await chainClient.getBlock({ blockTag: "latest" })).timestamp),
  });

  // Donor pledge register (pledges.ts). Off unless FEATURE_DONOR_PLEDGES=1.
  mountPledges(app, process.env, { db, reader, maintainer });

  // Public form: "my sarraf does not use Dovizir" (sarraf-requests.ts). Its own
  // database file, which the daily backup leaves out, so 90 days means 90 days.
  const requestKey = loadDataKey(process.env, "SARRAF_REQUEST_KEY");
  if (!requestKey) console.warn("[indexer] SARRAF_REQUEST_KEY unset or not 32 bytes: the sarraf request form refuses submissions");
  mountSarrafRequests(app, {
    db: openSarrafRequestsDb(process.env.SARRAF_REQUESTS_DB ?? join(dirname(cfg.dbPath), "sarraf-requests.db")),
    key: requestKey,
    reader,
    maintainer,
  });

  // Account recovery: phone + email requests for the maintainer to review, and
  // the backup-key lookup. The sender is checked HERE so a bad setting (the dev
  // sender on a real chain) stops the indexer instead of serving.
  const sender = await createCodeSender(process.env, cfg.chainId, () => chainClient.getChainId());
  const moduleRead = <T>(functionName: string, args: readonly unknown[] = []) =>
    chainClient.readContract({ address: A.recoveryModule, abi: recoveryModuleAbi, functionName, args } as never) as Promise<T>;
  const request = async (fn: string, account: string): Promise<ModuleRequest> => {
    const r = await moduleRead<{ x: string; y: string; readyAt: bigint; started: boolean }>(fn, [account]);
    return { x: r.x.toLowerCase(), y: r.y.toLowerCase(), readyAt: Number(r.readyAt), started: r.started };
  };
  const recovery = registerRecoveryRoutes(app, {
    db,
    chainId: cfg.chainId,
    guard: cfg.protocolGuard,
    moduleAddress: A.recoveryModule,
    verifier: verifierOf(chainClient),
    reader,
    pepper,
    sender,
    maintainer,
    sarrafOf,
    notify,
    sendsPerDay: Number(process.env.RECOVERY_SENDS_PER_DAY) || undefined,
    log: (m) => console.log(m),
    eligible: async (account) => isCertified(account) || (await sarrafOf(account)) !== ZERO,
    newSarrafOf: (account) => newSarrafOf(recentEvents(), account),
    chain: {
      optedIn: (a) => moduleRead<boolean>("dovizirRecoveryOf", [a]),
      signer: async () => {
        const s = await moduleRead<string>("dovizirRecoverer");
        return s === ZERO ? null : s;
      },
      dovizirRequest: (a) => request("dovizirRequestOf", a),
      sarrafRequest: (a) => request("requestOf", a),
      isOwnerKey: async (a, x, y) => {
        const address = a as `0x${string}`;
        if (!(await chainClient.getCode({ address }))) return false;
        return chainClient.readContract({
          address,
          abi: parseAbi(["function isOwnerPublicKey(bytes32 x, bytes32 y) view returns (bool)"]),
          functionName: "isOwnerPublicKey",
          args: [x as `0x${string}`, y as `0x${string}`],
        });
      },
    },
  });
  afterRecovery = () => void recovery.tick().catch((e) => console.log(`[recovery] ${(e as Error).name}`));

  // The maintainer app (maintainer.ts). Thresholds: the names and defaults of ops/prod/health.mjs.
  const celo = cfg.chainId === 42220 || cfg.chainId === 11142220;
  const gasMin = (name: string, onCelo: string, other: string) => {
    const set = process.env[name]?.trim() ?? "";
    return parseEther(/^\d+(\.\d+)?$/.test(set) ? set : celo ? onCelo : other);
  };
  const gasSources: GasSource[] = [
    ["executor", cfg.bundlerExecutor, gasMin("MIN_EXECUTOR", "20", "0.02")] as const,
    ["utility", cfg.bundlerUtility, gasMin("MIN_UTILITY", "5", "0.01")] as const,
    ["keeper", keeperAccount?.address ?? ZERO, gasMin("MIN_KEEPER", "1", "0.001")] as const,
  ].map(([role, address, minimum]) => ({ role, address, minimum, balance: () => chainClient.getBalance({ address: address as `0x${string}` }) }));
  gasSources.push({
    role: "paymaster",
    address: A.paymaster,
    minimum: gasMin("MIN_PAYMASTER", "20", "0.05"),
    balance: () => chainClient.readContract({ address: A.paymaster, abi: paymasterViews, functionName: "maintainerFund" }),
  });
  const services: Record<string, () => Promise<unknown>> = {};
  const appUrl = process.env.APP_URL?.trim();
  const ask = async (url: string, init: RequestInit = {}) => {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  };
  if (appUrl) services.app = async () => void (await (await ask(appUrl)).body?.cancel());
  if (bundlerUrl)
    services.bundler = async () => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] });
      const r = (await (await ask(bundlerUrl, { method: "POST", headers: { "content-type": "application/json" }, body })).json()) as { result?: string[] };
      if (!r.result?.some((e) => e.toLowerCase() === A.entryPoint)) throw new Error("EntryPoint not served");
    };
  const warn = (m: string) => console.warn(`[maintainer] ${m}`);
  const part = <T>(file: string, name: string) => optional<T>(new URL(file, import.meta.url), name, warn);
  const collector = collectorFrom(process.env.MAINTAINER_COLLECTOR_TOKEN, warn);
  const maintainerApp = mountMaintainer(app, {
    db,
    startBlock: cfg.startBlock,
    reader,
    maintainer,
    guard: cfg.protocolGuard,
    chain: viemMaintainerChain(chainClient, A),
    gas: () => gasSources.filter((g) => g.address !== ZERO),
    services,
    findSuspicious: await part<FindSuspicious>("./maintainer-rules.ts", "findSuspicious"),
    businessChanges: (events) => businessChanges(db, events),
    refusals: cfg.tomanEscrow === ZERO ? null : viemRefusalChain(chainClient, cfg.tomanEscrow, cfg.startBlock),
    names: () => {
      const profiles = loadProfiles(profilesPath);
      return (s) => profiles[s]?.name;
    },
    push: pushService,
    collector,
    dailyHour: dailyHour(process.env.MAINTAINER_DAILY_HOUR_UTC),
    maxLag: Number(process.env.MAX_LAG) || undefined,
    log: (m) => console.log(`[maintainer] ${m}`),
  });
  registerBusinessDetails(app, { db, chainId: cfg.chainId, guard: cfg.protocolGuard, chain: chainClient, reader, roles: maintainerApp.roles, collector, key: tomanKey });
  if (configured) {
    afterMaintainer = () => void maintainerApp.afterSync();
    setInterval(() => void maintainerApp.tick(), 60_000).unref();
  }

  // Offline notes are out of v1: off unless explicitly enabled.
  registerSerialRoutes(app, { db, now, enabled: process.env.INDEXER_ENABLE_NOTES === "1" });

  // Has an account ever set or cleared a recoverer? (the app's auto opt-in gate)
  registerRecoveryHistory(app, {
    db,
    module: cfg.addresses.recoveryModule,
    startBlock: cfg.startBlock,
    reorgDepth: cfg.reorgDepth,
  });

  await app.listen({ port: cfg.port, host: "0.0.0.0" });
  console.log(
    `[indexer] API on :${cfg.port} — chain ${cfg.chainId}, ${configured ? "syncing" : "idle (unconfigured)"}`,
  );
}

redactProcessOutput();
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
