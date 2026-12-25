/**
 * Dovizir indexer REST API (Fastify). Boots the SQLite store, kicks off the
 * background event-sync loop, and serves derived state for the Sarraf desk.
 *
 * Endpoints:
 *   GET  /health                 liveness + sync cursor
 *   GET  /stats                  network totals
 *   GET  /snapshot               desk payload (stats + every sarraf book)
 *   GET  /sarraf/:addr           coverage + cert + members + computed credit + pnl
 *   GET  /sarraf/:addr/pnl       act-2 yardstick P&L only
 *   GET  /sarraf/:addr/activity  desk ledger (read session: the sarraf / maintainer)
 *   GET  /member/:addr           balance, sponsor, tx history (read session: self / home sarraf / maintainer)
 *   GET  /member/:addr/activity  recent IOU transfers (same rule; private-reads.ts)
 *   GET|POST /serials...         offline notes; off unless INDEXER_ENABLE_NOTES=1
 *   GET  /recovery/history/:addr did the account ever set/clear a recoverer
 *   GET  /admin/sarrafs          maintainer console: every sarraf + stored profile
 *   POST /admin/sarraf-profile   maintainer-signed name / logo / listed
 *   GET  /admin/ops              maintainer read session: recoveries, gas, payouts, protocol
 *   POST /members/shop           desk-signed shop mark;  GET /members/:addr/shop
 *   GET  /push/key, POST|DELETE /push/subscribe   web push (push.ts; best effort)
 */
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
import { certStatus, certifiedSarrafs } from "./derive.js";
import { loadProfiles, profileFor } from "./profiles.js";
import {
  initDirectorySchema,
  registerContact,
  resolveContact,
} from "./directory.js";
import { buildSources, runSyncLoop } from "./sync.js";
import { sarrafView, snapshot } from "./store.js";
import { networkStats, sarrafPnl } from "./derive.js";
import { initRampSchema } from "./ramp-store.js";
import { initP2pSchema } from "./p2p-store.js";
import { mountCashIn } from "./cashin-mount.js";
import { registerTradeRoutes } from "./trade-routes.js";
import { initMembersSchema, registerMembersRoutes } from "./members.js";
import { registerAdminRoutes } from "./admin-routes.js";
import { registerOpsRoutes } from "./ops.js";
import { redactErrorReplies, redactProcessOutput } from "./redact.js";
import { entryPointViews, insuranceFundViews, issuanceViews, usdtBalanceView } from "./ops-abi.js";
import { parseAbi, parseEventLogs } from "viem";
import {
  createPushService,
  initPushSchema,
  loadOrCreateVapid,
  parseHostList,
  registerPushRoutes,
  webPushSender,
  type Notifier,
} from "./push.js";
import { createRecoveryAlerter, initRecoveryAlertSchema } from "./recovery-alerts.js";

const guardAbi = parseAbi(["function maintainer() view returns (address)"]);
const memberRegistryAbi = parseAbi(["function sarrafOf(address member) view returns (address)"]);
const ZERO = "0x0000000000000000000000000000000000000000";
const kycTierAbi = parseAbi(["function tierOf(address member) view returns (uint8)"]);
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
  // Shop cash-in (v1.1): settles from the indexed transfers after each pass.
  let cashInReconcile: (() => void) | undefined;
  if (configured) {
    const client = makeClient(cfg.rpcUrl);
    const sources = buildSources(cfg);
    void runSyncLoop({ db, cfg, client, sources, notify, afterSync: () => {
      cashInReconcile?.();
      recoveryTick?.();
    }, log: (m) => console.log(`[sync] ${m}`) }, stop);
  } else {
    console.warn(
      "[indexer] contract addresses unset — API serving empty state. " +
        "Run Deploy.s.sol and point DEPLOYMENTS_DIR/CHAIN_ID at it.",
    );
  }

  const now = () => Math.floor(Date.now() / 1000);
  const profilesPath = process.env.SARRAF_PROFILES_PATH ?? "./sarraf-profiles.json";
  const chainClient = makeClient(cfg.rpcUrl);

  app.get("/health", async () => ({
    ok: true,
    chainId: cfg.chainId,
    configured,
    lastSyncedBlock: getLastBlock(db, cfg.startBlock).toString(),
    events: eventCount(db),
  }));

  app.get("/stats", async () => networkStats(allEvents(db)));

  app.get("/snapshot", async () => snapshot(db, now()));

  app.get("/sarraf/:addr", async (req, reply) => {
    const parsed = addr.safeParse((req.params as { addr: string }).addr);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    return sarrafView(allEvents(db), parsed.data, now());
  });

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

  // ---- contact directory (Phase 3 / G6) --------------------------------
  // The pepper lives ONLY in the environment. Unset => the directory answers
  // 503 rather than silently running with a hardcoded key — a default pepper
  // would make every deployment's hashes mutually crackable.
  const DIR_PEPPER = process.env.DIRECTORY_PEPPER ?? "";
  const DIR_ADMIN = process.env.DIRECTORY_ADMIN_TOKEN ?? "";
  initDirectorySchema(db);

  app.post("/directory/register", async (req, reply) => {
    if (!DIR_PEPPER || !DIR_ADMIN) return reply.code(503).send({ error: "directory not configured" });
    // Registration re-points an identifier at a wallet, so an open endpoint
    // would let anyone hijack a phone number. Desk-held token in the pilot;
    // OTP-verified self-serve replaces this with the onboarding flow.
    if (req.headers["x-directory-admin"] !== DIR_ADMIN) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const body = z
      .object({ identifier: z.string().min(3).max(200), wallet: addr })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.message });
    registerContact(db, DIR_PEPPER, body.data.identifier, body.data.wallet);
    return reply.code(201).send({ ok: true });
  });

  app.get("/directory/resolve", async (req, reply) => {
    if (!DIR_PEPPER) return reply.code(503).send({ error: "directory not configured" });
    const q = z
      .object({ id: z.string().min(3).max(200) })
      .safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: q.error.message });
    // Rate-limit key: the caller's network identity. A spoofable body field
    // would let a scanner mint fresh requesters per call.
    const requester = req.ip;
    try {
      const hit = resolveContact(db, DIR_PEPPER, q.data.id, requester, now() * 1000);
      return { wallet: hit?.wallet ?? null };
    } catch (e) {
      if (String(e).includes("rate limited")) return reply.code(429).send({ error: "rate limited" });
      throw e;
    }
  });

  // Fiat-ramp product layer: rates, RFQ, on/off-ramp orders + receipt evidence.
  // The chain client lets smart-account (passkey) sarrafs sign rates/quotes.
  // P2P escrow (fiat-ramp §4) is cut from v1: its routes are not served
  // unless INDEXER_ENABLE_P2P=1 (dev only; they trust an unsigned `?as=`).
  // Certification comes from the synced SarrafRegistry events (same source
  // as /sarraf/:addr). One event scan serves a burst of checks (GET /rates).
  let certCache: { at: number; events: ReturnType<typeof allEvents> } | null = null;
  const isCertified = (sarraf: string) => {
    const t = Date.now();
    if (!certCache || t - certCache.at > 2000) certCache = { at: t, events: allEvents(db) };
    return certStatus(certCache.events, sarraf);
  };
  // Off-ramp IOU reports: the receipt must show a successful IOU transfer of
  // the order amount from the customer to the sarraf (TransferSingle/Batch
  // logs of OUR IouToken; the tx sender may be a bundler for smart accounts).
  const verifyIouTransfer = async (q: { txHash: string; from: string; to: string; amount: bigint }) => {
    const iou = cfg.addresses.iouToken.toLowerCase();
    if (iou === ZERO) return "IOU token not configured";
    let rc;
    try {
      rc = await chainClient.waitForTransactionReceipt({ hash: q.txHash as `0x${string}`, timeout: 20_000 });
    } catch {
      return "transaction not found on-chain (yet)";
    }
    if (rc.status !== "success") return "transaction failed on-chain";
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
    p2p: process.env.INDEXER_ENABLE_P2P === "1",
    notify,
  });
  // Off unless FEATURE_SHOP_CASH_IN=1: its routes do not exist (404).
  cashInReconcile = mountCashIn(app, process.env, {
    db,
    chainId: cfg.chainId,
    guard: cfg.protocolGuard,
    chain: chainClient,
    reader,
    isCertified,
    notify,
    sarrafOf: async (account) =>
      chainClient.readContract({
        address: cfg.addresses.memberRegistry,
        abi: memberRegistryAbi,
        functionName: "sarrafOf",
        args: [account as `0x${string}`],
      }),
    tierOf: async (account) =>
      Number(
        await chainClient.readContract({
          address: cfg.kycRegistry!,
          abi: kycTierAbi,
          functionName: "tierOf",
          args: [account as `0x${string}`],
        }),
      ),
    head: async () => Number(await chainClient.getBlockNumber({ cacheTime: 0 })),
  })?.reconcile;
  registerPushRoutes(app, {
    db,
    reader,
    publicKey: vapidPublic,
    hosts: parseHostList(process.env.PUSH_ENDPOINT_HOSTS),
  });
  registerMembersRoutes(app, {
    db,
    notify,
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
  });

  // Per-person history (/member/:addr[/activity], /sarraf/:addr/activity):
  // read session; self, the member's home sarraf, or the maintainer.
  registerPrivateReads(app, { db, reader, maintainer });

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
      feeTreasury: A.feeTreasury,
      insuranceFund: A.insuranceFund,
      recoveryModule: A.recoveryModule,
      executor: cfg.bundlerExecutor,
      utility: cfg.bundlerUtility,
    },
    chain: {
      head: () => chainClient.getBlockNumber(),
      headTime: async () => Number((await chainClient.getBlock({ blockTag: "latest" })).timestamp),
      issuance: async (sarrafs) => {
        const at = { address: A.reservePool, abi: issuanceViews } as const;
        const [deployedAt, totalIssued, activatedAt, rateBps, treasuryBalance] = await Promise.all([
          chainClient.readContract({ ...at, functionName: "deployedAt" }),
          chainClient.readContract({ ...at, functionName: "totalIssued" }),
          chainClient.readContract({ ...at, functionName: "feeActivatedAt" }),
          chainClient.readContract({ address: cfg.protocolGuard, abi: issuanceViews, functionName: "issuanceFeeBps" }),
          chainClient.readContract({ address: A.usdt, abi: usdtBalanceView, functionName: "balanceOf", args: [A.feeTreasury] }),
        ]);
        return {
          deployedAt: Number(deployedAt),
          totalIssued,
          activatedAt: Number(activatedAt),
          rateBps: Number(rateBps),
          treasuryBalance,
          sarrafs: await Promise.all(
            sarrafs.map(async (sarraf) => {
              const args = [sarraf as `0x${string}`] as const;
              const [issuedBeforeFee, earlyAdopter, exempt] = await Promise.all([
                chainClient.readContract({ ...at, functionName: "issuedBeforeFee", args }),
                chainClient.readContract({ ...at, functionName: "isEarlyAdopter", args }),
                chainClient.readContract({ ...at, functionName: "isFeeExempt", args }),
              ]);
              return { sarraf, issuedBeforeFee, earlyAdopter, exempt };
            }),
          ),
        };
      },
      paymasterInfo: async () => {
        const i = await chainClient.readContract({ address: A.entryPoint, abi: entryPointViews, functionName: "getDepositInfo", args: [A.paymaster] });
        return { deposit: i.deposit, staked: i.staked, stake: i.stake, unstakeDelaySec: Number(i.unstakeDelaySec), withdrawTime: Number(i.withdrawTime) };
      },
      balance: (a) => chainClient.getBalance({ address: a as `0x${string}` }),
      fund: async () => {
        const [total, overseeing, maintenance] = await Promise.all(
          (["totalReserves", "overseeingShare", "maintenanceShare"] as const).map((fn) =>
            chainClient.readContract({ address: A.insuranceFund, abi: insuranceFundViews, functionName: fn }),
          ),
        );
        return { total, overseeing, maintenance };
      },
    },
  });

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
