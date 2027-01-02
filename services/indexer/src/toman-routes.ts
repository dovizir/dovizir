/**
 * Toman through representatives, stage 2 REST surface (toman-store.ts holds
 * the rules). Every read needs a read session; money-bearing changes also
 * carry an EIP-712 signature (sdk/toman.ts), rebuilt server-side and verified
 * through the chain client (passkey smart accounts: ERC-1271 / ERC-6492).
 *
 *   GET  /toman/settings                   bank limits, fees, deal limits (public)
 *   POST /admin/toman-settings             maintainer-signed settings
 *   POST /toman/names                      a sarraf's signed NameCheck for its own member
 *   GET  /toman/names/me                   my name: checked or not, by whom, when
 *   GET  /toman/names/:member              the member's own sarraf: that member's check
 *   POST /toman/reps                       the sarraf appoints / changes / pauses (signed)
 *   GET  /toman/reps                       the sarraf's toman map (every representative + figures)
 *   GET  /toman/rep                        my representative record, accounts and figures
 *   POST /toman/rep/self                   open/closed, own toman offer, lowered limits, "limit used up"
 *   POST /toman/rep/accept-pos             the representative accepts the two کارتخوان risks (signed)
 *   POST /toman/rep/accounts               register an account (bank, type, receives|pays)
 *   DELETE /toman/rep/accounts/:id         stop using an account
 *   GET  /toman/reps/:rep/ledger           the entries (the representative or its sarraf)
 *   POST /toman/reps/:rep/ledger           propose ledger entries (move, receive); handovers and hawala go through the settle routes
 *   POST /toman/reps/:rep/ledger/sign      co-sign entry hashes (signed batch)
 *   GET  /toman/reps/:rep/audit            re-verify the chain and every signature (sarraf / maintainer)
 *   POST /toman/reps/:rep/settle           the sarraf asks for toman back above the working amount
 *   GET  /toman/deals/:id                  a deal, to its parties (names released here)
 *   GET  /toman/deals/:id/card             the one shared card: the sarraf and the paying representative only
 *   …/toman/sales, /toman/rep/code, /toman/sale/terms   flow 1, the QR sale (toman-sale-routes.ts)
 *   …/toman/purchases, /toman/purchase/terms           flow 2, buying at a representative (toman-purchase-routes.ts)
 *   …/toman/handovers, /toman/reps/:rep/hawala, …/float settling with the sarraf, the float (toman-settle-routes.ts)
 *   …/toman/orders, /toman/order/terms                 flows 3 and 4, large orders with splitting (toman-order-routes.ts)
 *
 * The privacy rule of this product: members and shops never see a wallet
 * address or a transaction; people are shown by @handle (or checked name), a
 * sarraf by its listed name. Sarrafs may see addresses.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  TOMAN_AUTH_TTL_SECONDS,
  TOMAN_POS_RISKS_VERSION,
  tomanRepPayload,
  type TypedDataVerifier,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import { consumeOnce, initAuthSchema, verifierOf, verifySigned } from "./auth.js";
import { tokenBucket } from "./rate-limit.js";
import { initRampSchema } from "./ramp-store.js";
import type { DataKey } from "./toman-crypto.js";
import type { EscrowChain, NotReceivedRelay, OnLinked } from "./toman-escrow-chain.js";
import { openedScan } from "./toman-scan.js";
import { registerTomanSaleRoutes } from "./toman-sale-routes.js";
import { registerTomanPurchaseRoutes } from "./toman-purchase-routes.js";
import { purgeHandoverReceipts, registerTomanSettleRoutes } from "./toman-settle-routes.js";
import { initPurchaseSchema, purchaseByEscrowId, purgePurchaseReceipts } from "./toman-purchases.js";
import { initSaleSchema, purgeReceipts, saleByEscrowId } from "./toman-sales.js";
import { initOrderSchema, orderByEscrowId, purgeOrders } from "./toman-orders.js";
import { registerTomanOrderRoutes } from "./toman-order-routes.js";
import { registerTomanDisputeRoutes } from "./toman-dispute-routes.js";
import { dealContext, purgeEvidence, type DisputeChain } from "./toman-disputes.js";
import { registerTomanAnswers, type AnswerChain } from "./toman-answers.js";
import type { Notifier } from "./push.js";
import {
  canonicalJson,
  initTomanSettingsSchema,
  loadTomanSettings,
  saveTomanSettings,
  settingsWire,
  toWire,
} from "./toman-settings.js";
import {
  acceptPosRisks,
  accountsOf,
  addAccount,
  checkedName,
  dealCard,
  luhnOk,
  shebaOk,
  EntryRefused,
  entriesOf,
  figuresOf,
  getDeal,
  getRep,
  initTomanSchema,
  LedgerTampered,
  ledgerSignatures,
  MAX_PENDING_PROPOSALS,
  nameStatus,
  NAME_RE_BAD,
  patchRepSelf,
  posUsable,
  purgeEnded,
  recordLedgerSignature,
  removeAccount,
  repsOf,
  requestSettle,
  SettleRefused,
  storeNameCheck,
  upsertRep,
  appendEntries,
  AVG_MONTH_S,
  verifyChain,
  type Deployment,
  type Entry,
  type Figures,
  type Rep,
  type RepAccount,
} from "./toman-store.js";

export interface TomanDeps {
  db: DB;
  chainId: number;
  guard: string;
  chain?: TypedDataVerifier;
  /** TOMAN_DATA_KEY; null = names and cards are refused (fail closed). */
  key: DataKey | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer: () => Promise<string | null>;
  /** MemberRegistry sarrafOf from the indexed events; undefined = not a member. */
  homeOf: (account: string) => string | undefined;
  isSarraf: (account: string) => boolean;
  /** Certified now: what toman deals need (TomanEscrow refuses the others). */
  isCertified: (account: string) => boolean;
  sarrafName: (sarraf: string) => string | null;
  handleOf: (account: string) => string | null;
  /** TomanEscrow on chain (flow 1 sales); null/absent = not deployed: sales are refused. */
  escrow?: EscrowChain | null;
  now?: () => number;
  /** First block of the float-deal scan (the deployment's start block). */
  floatScanFrom?: bigint;
  /** TomanEscrow's dispute reads (stage 5); null/absent = disputes are off. */
  disputes?: DisputeChain | null;
  /** TomanEscrow's part events and deadlines (toman-answers.ts); null/absent = no reminders. */
  answers?: AnswerChain | null;
  /** Web push; absent = the app's own screens only. */
  notify?: Notifier;
  /** Sends a receiver's signed "not received" (the keeper's key); absent = off. */
  relay?: NotReceivedRelay | null;
  /** A deal became one of ours: the keeper may settle it. */
  onLinked?: OnLinked;
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const signature = z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/);
const issuedAt = z.union([z.number().int().nonnegative(), z.string().regex(/^\d{1,12}$/)]).transform(Number);
const toman = z.string().regex(/^\d{1,16}$/, "whole toman, digits only").transform(BigInt);
const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const nameText = z
  .string()
  .max(100)
  .refine((s) => s.trim().length > 0 && s === s.trim(), "name must be 1..100 characters, trimmed")
  .refine((s) => !NAME_RE_BAD.test(s), "name has control characters");
const bankCode = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, "bank code: lower-case letters, digits, dashes");

const nameBody = z.object({
  check: z.object({ sarraf: address, member: address, name: nameText, method: z.enum(["in-person", "service"]), issuedAt }).strict(),
  signature,
});
const appointBody = z.object({
  appoint: z
    .object({
      sarraf: address,
      representative: address,
      kind: z.enum(["branch", "shop"]),
      // Required, no default: the sarraf must set it before the representative starts.
      ceiling: toman,
      workingAmount: toman,
      pays: z.array(z.enum(["card", "pol", "paya", "satna"])).max(4),
      receives: z.array(z.enum(["pos", "transfer", "cash"])).max(3),
      commissionBps: z.number().int().min(0).max(100).default(10),
      paused: z.boolean(),
      issuedAt,
    })
    .strict(),
  signature,
});
const overridesBody = z
  .object({
    methods: z.record(z.enum(["card", "pol", "paya", "satna"]), z.object({ perTransfer: toman.optional(), perDay: toman.optional() }).strict()).optional(),
    person: z.record(z.enum(["personal", "business"]), z.object({ daily: toman.optional(), monthly: toman.optional() }).strict()).optional(),
  })
  .strict();
const selfBody = z
  .object({ open: z.boolean().optional(), ownOffer: toman.optional(), limits: overridesBody.optional(), usedUpToday: z.boolean().optional() })
  .strict();
const signedBody = z.object({ issuedAt, signature }).strict();
const accountBody = z
  .object({
    bank: bankCode,
    kind: z.enum(["personal", "business"]),
    receives: z.boolean(),
    pays: z.boolean(),
    hasCard: z.boolean().default(true),
    nickname: z.string().max(40).refine((s) => !NAME_RE_BAD.test(s), "nickname has control characters").default(""),
    // Flow 4: the number customers of a large purchase pay into (kept encrypted, shown only to that part's customer).
    card: z.string().regex(/^\d{16}$/).optional(),
    sheba: z.string().regex(/^IR\d{24}$/).optional(),
    holder: nameText.optional(),
  })
  .strict()
  .refine((a) => a.receives || a.pays, "an account receives, pays, or both")
  .refine((a) => (!a.card && !a.sheba) || !!a.holder, "the name on the account, with its number");
// The refs the flows book themselves (a large order's parts) are theirs: a proposed entry cannot take one.
const ref = z
  .string()
  .max(80)
  .regex(/^[\w:.-]*$/)
  .refine((r) => !/^order(in|out):/.test(r), "that reference is the app's own");
const proposeBody = z
  .object({
    entries: z
      .array(
        z.discriminatedUnion("kind", [
          // Settling goes through its own routes (toman-settle-routes.ts): a handover carries its
          // receipt and is confirmed by its receiver; buying toman with hawala is read on chain.
          z.object({ kind: z.literal("move"), amount: toman, account: z.string().max(64), toAccount: z.string().max(64) }).strict(),
          // Toman that reached the representative outside a deal (e.g. handed over by the sarraf), into a named account.
          z.object({ kind: z.literal("receive"), amount: toman, account: z.string().min(1).max(64), method: z.enum(["transfer", "cash"]), ref }).strict(),
        ]),
      )
      .min(1)
      .max(10),
  })
  .strict();
const signBody = z.object({ hashes: z.array(hash32).min(1).max(50), issuedAt, signature }).strict();
const settleBody = z.object({ amount: toman.optional() }).strict();
const settingsBody = z.object({ settings: z.unknown(), issuedAt, signature }).strict();

const str = (x: bigint) => x.toString();

export function registerTomanRoutes(
  app: FastifyInstance,
  deps: TomanDeps,
): { purge: () => number; syncSales: (dealId?: bigint) => Promise<void>; syncDisputes: (dealId?: bigint) => Promise<void>; syncAnswers: () => Promise<void>; knownDeal: (dealId: bigint) => boolean } {
  const { db, chainId, key } = deps;
  const guard = deps.guard as `0x${string}`;
  const d: Deployment = { chainId, guard };
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const verifier = verifierOf(deps.chain);
  initAuthSchema(db);
  initTomanSchema(db);
  initTomanSettingsSchema(db);
  initSaleSchema(db);
  initPurchaseSchema(db);
  initOrderSchema(db);
  initRampSchema(db); // the mid rate comes from the sarraf's published rate
  const writes = tokenBucket({ burst: 60, perSecond: 0.5, now });
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };
  const fresh = (t: number) => Math.abs(now() - t) <= TOMAN_AUTH_TTL_SECONDS;

  const isMaintainer = async (who: string) => {
    try {
      const m = await deps.maintainer();
      return !!m && m.toLowerCase() === who;
    } catch {
      return false;
    }
  };
  const limited = (who: string, reply: FastifyReply) => {
    const r = writes(who);
    if (r.ok) return false;
    reply.header("retry-after", String(r.retryAfter)).code(429).send({ error: "too many changes, slow down" });
    return true;
  };
  const sarrafLabel = (sarraf: string) => ({ name: deps.sarrafName(sarraf), handle: deps.handleOf(sarraf) });
  const noKey = (reply: FastifyReply) => reply.code(503).send({ error: "toman names and cards are off: the server has no data key" });

  // ------------------------------------------------------------------ settings

  app.get("/toman/settings", async () => toWire(loadTomanSettings(db)));

  // 400 holidays and the longest signature are about 16 KB.
  app.post("/admin/toman-settings", { bodyLimit: 32 * 1024 }, async (req, reply) => {
    // Per IP before the signature check: each attempt can cost a chain call (ERC-1271).
    if (limited(`ip:${req.ip}`, reply)) return reply;
    const b = settingsBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const w = settingsWire.safeParse(b.data.settings);
    if (!w.success) return reply.code(400).send({ error: `settings: ${w.error.issues[0]?.path.join(".")} ${w.error.issues[0]?.message}` });
    if (!fresh(b.data.issuedAt)) return reply.code(401).send({ error: "stale update" });
    let maintainer: string | null = null;
    try {
      maintainer = await deps.maintainer();
    } catch {
      maintainer = null;
    }
    if (!maintainer) return reply.code(503).send({ error: "maintainer unknown (chain unreachable)" });
    const typed = buildTomanActionTypedData(
      { party: maintainer as `0x${string}`, subject: "toman", action: "settings", payload: canonicalJson(w.data), issuedAt: BigInt(b.data.issuedAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(verifier, maintainer, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature is not the maintainer's" });
    if (!saveTomanSettings(db, w.data, b.data.issuedAt, now()))
      return reply.code(409).send({ error: "an equal or newer update is already applied" });
    return reply.code(201).send({ ok: true, settings: toWire(loadTomanSettings(db)) });
  });

  // ------------------------------------------------------------------ checked names

  app.post("/toman/names", async (req, reply) => {
    if (!key) return noKey(reply);
    const b = nameBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const c = b.data.check;
    const sarraf = c.sarraf.toLowerCase();
    const member = c.member.toLowerCase();
    // Per IP before the signature check (a flood of bad signatures cannot use up the sarraf's budget).
    if (limited(`ip:${req.ip}`, reply)) return reply;
    if (!fresh(c.issuedAt)) return reply.code(401).send({ error: "stale check: sign again" });
    const typed = buildNameCheckTypedData(
      { sarraf: c.sarraf as `0x${string}`, member: c.member as `0x${string}`, name: c.name, method: c.method, issuedAt: BigInt(c.issuedAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(verifier, sarraf, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature does not match the sarraf" });
    if (!deps.isCertified(sarraf))
      return reply.code(403).send({ error: "only a certified sarraf checks names for toman deals", code: "sarraf-not-certified" });
    // Re-read after the await: a member who moved meanwhile is not this sarraf's.
    if (deps.homeOf(member) !== sarraf) return reply.code(403).send({ error: "a sarraf checks only its own members' names" });
    if (!consumeOnce(db, typed, c.issuedAt + TOMAN_AUTH_TTL_SECONDS, now())) return reply.code(409).send({ error: "check already used; sign again" });
    const r = storeNameCheck(db, key, { member, sarraf, name: c.name, method: c.method, issuedAt: c.issuedAt, signature: b.data.signature }, now());
    if (r === "stale") return reply.code(409).send({ error: "an equal or newer check is stored" });
    return reply.code(201).send({ ok: true, member, method: c.method, checkedAt: c.issuedAt });
  });

  const nameView = (member: string, withName: boolean) => {
    const home = deps.homeOf(member);
    const s = nameStatus(db, member, home);
    const n = withName && s.checked ? checkedName(db, key, member, home) : null;
    return {
      checked: s.checked && (!withName || !!n),
      void: s.void,
      by: s.sarraf ? sarrafLabel(s.sarraf) : null,
      method: s.method,
      checkedAt: s.checkedAt,
      sarrafNotCertified: !!home && !deps.isCertified(home),
      ...(withName ? { name: n?.name ?? null } : {}),
    };
  };

  app.get("/toman/names/me", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!key) return noKey(reply);
    return nameView(who, true);
  });

  app.get("/toman/names/:member", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!key) return noKey(reply);
    const p = address.safeParse((req.params as { member: string }).member);
    if (!p.success) return reply.code(400).send({ error: "bad address" });
    const member = p.data.toLowerCase();
    if (deps.homeOf(member) !== who) return reply.code(403).send({ error: "only the member's own sarraf" });
    return { member, ...nameView(member, true) };
  });

  // ------------------------------------------------------------------ representatives

  // Small body limits here and below: zod checks every element of an array, even past its .max().
  app.post("/toman/reps", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    // Per IP before the body is checked: no session is needed to get here.
    if (limited(`ip:${req.ip}`, reply)) return reply;
    const b = appointBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const a = b.data.appoint;
    const sarraf = a.sarraf.toLowerCase();
    const rep = a.representative.toLowerCase();
    if (a.ceiling <= 0n) return reply.code(400).send({ error: "set a ceiling the sarraf can afford to lose before the representative starts" });
    if (!fresh(a.issuedAt)) return reply.code(401).send({ error: "stale: sign again" });
    const terms = {
      kind: a.kind,
      ceiling: a.ceiling.toString(),
      workingAmount: a.workingAmount.toString(),
      pays: a.pays,
      receives: a.receives,
      commissionBps: a.commissionBps,
      paused: a.paused,
    };
    const typed = buildTomanActionTypedData(
      { party: sarraf as `0x${string}`, subject: rep, action: "appoint", payload: tomanRepPayload(terms), issuedAt: BigInt(a.issuedAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(verifier, sarraf, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature does not match the sarraf" });
    if (!deps.isCertified(sarraf)) return reply.code(403).send({ error: "only a certified sarraf appoints representatives", code: "sarraf-not-certified" });
    const home = deps.homeOf(rep);
    if (a.kind === "shop" && home !== sarraf) return reply.code(403).send({ error: "a shop representative must be this sarraf's sponsored member" });
    // A branch is the sarraf's own: never another sarraf (who would then be locked out of
    // appointing itself), never another sarraf's member.
    if (a.kind === "branch" && rep !== sarraf && (deps.isSarraf(rep) || (home !== undefined && home !== sarraf)))
      return reply.code(403).send({ error: "that account belongs to another sarraf" });
    if (!consumeOnce(db, typed, a.issuedAt + TOMAN_AUTH_TTL_SECONDS, now())) return reply.code(409).send({ error: "already used; sign again" });
    const r = upsertRep(
      db,
      sarraf,
      rep,
      { kind: a.kind, ceiling: a.ceiling, workingAmount: a.workingAmount, pays: a.pays, receives: a.receives, commissionBps: a.commissionBps, paused: a.paused },
      a.issuedAt,
      now(),
    );
    if (r === "taken") return reply.code(409).send({ error: "already a representative of another sarraf" });
    if (r === "stale") return reply.code(409).send({ error: "equal or newer terms are stored" });
    return reply.code(201).send({ ok: true, representative: sarrafRepView(getRep(db, rep)!) });
  });

  /** Figures as strings; null if the ledger does not verify (the screens say so, nothing counts). */
  const figures = (rep: string): Record<string, unknown> | { tampered: true } | null => {
    try {
      const f = figuresOf(db, rep, loadTomanSettings(db), d, now());
      return f ? figuresView(f) : null;
    } catch (e) {
      if (e instanceof LedgerTampered) {
        console.error(`[toman] ledger of a representative does not verify at entry ${e.seq}`);
        return { tampered: true };
      }
      throw e;
    }
  };

  const sarrafRepView = (r: Rep) => ({
    representative: r.rep,
    handle: deps.handleOf(r.rep),
    kind: r.kind,
    ceiling: str(r.ceiling),
    workingAmount: str(r.workingAmount),
    pays: r.pays,
    receives: r.receives,
    posAccepted: r.posAcceptedAt !== null,
    posUsable: posUsable(r),
    commissionBps: r.commissionBps,
    paused: r.paused,
    open: r.open,
    ownOffer: str(r.ownOffer),
    settle: r.settle && { amount: str(r.settle.amount), at: r.settle.at, due: r.settle.due },
    appointedAt: r.appointedAt,
  });

  app.get("/toman/reps", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!deps.isSarraf(who)) return reply.code(403).send({ error: "the sarraf desk only" });
    return {
      representatives: repsOf(db, who).map((r) => ({
        ...sarrafRepView(r),
        accounts: accountsOf(db, r.rep).map(accountView),
        figures: figures(r.rep),
      })),
    };
  });

  /** What the representative (a shop: a member) reads about itself: the sarraf by name, no addresses. */
  app.get("/toman/rep", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const r = getRep(db, who);
    if (!r) return reply.code(404).send({ error: "not a representative" });
    const { representative: _a, handle: _h, ...terms } = sarrafRepView(r);
    return {
      representative: { ...terms, sarraf: sarrafLabel(r.sarraf), limits: overridesView(r) },
      accounts: accountsOf(db, r.rep).map(accountView),
      figures: figures(r.rep),
    };
  });

  app.post("/toman/rep/self", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (limited(who, reply)) return reply;
    const r = getRep(db, who);
    if (!r) return reply.code(404).send({ error: "not a representative" });
    const b = selfBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    patchRepSelf(db, who, b.data, loadTomanSettings(db), now());
    return { ok: true };
  });

  app.post("/toman/rep/accept-pos", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const r = getRep(db, who);
    if (!r) return reply.code(404).send({ error: "not a representative" });
    if (!r.receives.includes("pos")) return reply.code(409).send({ error: "the sarraf has not chosen کارتخوان for you" });
    const b = signedBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (!fresh(b.data.issuedAt)) return reply.code(401).send({ error: "stale: sign again" });
    const typed = buildTomanActionTypedData(
      { party: who as `0x${string}`, subject: who, action: "accept-pos", payload: TOMAN_POS_RISKS_VERSION, issuedAt: BigInt(b.data.issuedAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(verifier, who, typed, b.data.signature))) return reply.code(401).send({ error: "signature does not match" });
    if (!consumeOnce(db, typed, b.data.issuedAt + TOMAN_AUTH_TTL_SECONDS, now())) return reply.code(409).send({ error: "already used; sign again" });
    acceptPosRisks(db, who, now());
    return { ok: true, risks: TOMAN_POS_RISKS_VERSION };
  });

  app.post("/toman/rep/accounts", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (limited(who, reply)) return reply;
    if (!getRep(db, who)) return reply.code(404).send({ error: "not a representative" });
    const b = accountBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (accountsOf(db, who).length >= 20) return reply.code(409).send({ error: "at most 20 accounts" });
    const { card, sheba, holder, ...a } = b.data;
    if (card && !luhnOk(card)) return reply.code(422).send({ error: "check the card number", code: "card-invalid" });
    if (sheba && !shebaOk(sheba)) return reply.code(422).send({ error: "check the شبا", code: "sheba-invalid" });
    if ((card || sheba) && !key) return noKey(reply);
    const number = card || sheba ? { key, value: { ...(card ? { card } : {}), ...(sheba ? { sheba } : {}), holder: holder! } } : undefined;
    return reply.code(201).send({ account: accountView(addAccount(db, who, a, now(), number)) });
  });

  app.delete("/toman/rep/accounts/:id", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const { id } = req.params as { id: string };
    if (!removeAccount(db, who, id, now())) return reply.code(404).send({ error: "no such account" });
    return { ok: true };
  });

  // ------------------------------------------------------------------ ledger

  /** The representative or its sarraf; anyone else 403. */
  const side = (who: string | null, repParam: string): { r: Rep; as: "representative" | "sarraf" } | { code: number; error: string } => {
    if (!who) return { code: 401, error: unauth.error };
    const p = address.safeParse(repParam);
    if (!p.success) return { code: 400, error: "bad address" };
    const r = getRep(db, p.data);
    if (!r) return { code: 404, error: "not a representative" };
    if (who === r.rep) return { r, as: "representative" };
    if (who === r.sarraf) return { r, as: "sarraf" };
    return { code: 403, error: "only the representative and its sarraf" };
  };

  app.get("/toman/reps/:rep/ledger", async (req, reply) => {
    const s = side(deps.reader(req), (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    const entries = entriesOf(db, s.r.rep);
    let verified = true;
    try {
      verifyChain(entries, d);
    } catch {
      verified = false;
    }
    return { verified, entries: entries.map((e) => entryView(e, s.as === "sarraf")), figures: figures(s.r.rep) };
  });

  app.post("/toman/reps/:rep/ledger", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (limited(who!, reply)) return reply;
    const b = proposeBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const items = [];
    for (const e of b.data.entries) {
      // The side the toman leaves records the send; the receiver records the arrival.
      if (s.as !== "representative") return reply.code(403).send({ error: `${e.kind} is recorded by the representative` });
      items.push(e);
    }
    try {
      const out = appendEntries(db, d, s.r.rep, who!, items, now(), { maxPending: MAX_PENDING_PROPOSALS });
      return reply.code(201).send({ entries: out.map((e) => entryView(e, s.as === "sarraf")) });
    } catch (e) {
      if (e instanceof EntryRefused) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });

  app.post("/toman/reps/:rep/ledger/sign", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (limited(who!, reply)) return reply;
    const b = signBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (!fresh(b.data.issuedAt)) return reply.code(401).send({ error: "stale: sign again" });
    const hashes = b.data.hashes.map((h) => h.toLowerCase() as `0x${string}`);
    const typed = buildTomanLedgerSignTypedData(
      { party: who as `0x${string}`, representative: s.r.rep as `0x${string}`, entries: hashes, issuedAt: BigInt(b.data.issuedAt) },
      chainId,
      guard,
    );
    if (!(await verifySigned(verifier, who!, typed, b.data.signature))) return reply.code(401).send({ error: "signature does not match" });
    if (!consumeOnce(db, typed, b.data.issuedAt + TOMAN_AUTH_TTL_SECONDS, now())) return reply.code(409).send({ error: "already used; sign again" });
    try {
      verifyChain(entriesOf(db, s.r.rep), d);
      const r = recordLedgerSignature(db, s.r.rep, who!, hashes, b.data.issuedAt, b.data.signature, now());
      return { ok: true, signed: r.signed.length, counted: r.counted, figures: figures(s.r.rep) };
    } catch (e) {
      if (e instanceof EntryRefused) return reply.code(400).send({ error: e.message });
      if (e instanceof LedgerTampered) return reply.code(409).send({ error: "the ledger does not verify: nothing can be signed" });
      throw e;
    }
  });

  app.get("/toman/reps/:rep/audit", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    const p = address.safeParse((req.params as { rep: string }).rep);
    if (!p.success) return reply.code(400).send({ error: "bad address" });
    const r = getRep(db, p.data);
    if (!r) return reply.code(404).send({ error: "not a representative" });
    if (who !== r.sarraf && !(await isMaintainer(who))) return reply.code(403).send({ error: "the sarraf or the maintainer" });
    return auditLedger(db, d, verifier, r.rep);
  });

  app.post("/toman/reps/:rep/settle", async (req, reply) => {
    const who = deps.reader(req);
    const s = side(who, (req.params as { rep: string }).rep);
    if ("code" in s) return reply.code(s.code).send({ error: s.error });
    if (s.as !== "sarraf") return reply.code(403).send({ error: "the sarraf asks for toman back" });
    const b = settleBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const settings = loadTomanSettings(db);
    try {
      const f = figuresOf(db, s.r.rep, settings, d, now())!;
      const r = requestSettle(db, s.r.rep, f, b.data.amount, settings, now());
      return reply.code(201).send({ ok: true, amount: str(r.amount), due: r.due });
    } catch (e) {
      if (e instanceof SettleRefused) return reply.code(409).send({ error: e.message });
      if (e instanceof LedgerTampered) return reply.code(409).send({ error: "the ledger does not verify" });
      throw e;
    }
  });

  // ------------------------------------------------------------------ deals

  app.get("/toman/deals/:id", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!key) return noKey(reply);
    const deal = getDeal(db, (req.params as { id: string }).id);
    if (!deal) return reply.code(404).send({ error: "no such deal" });
    const role = who === deal.customer ? "customer" : who === deal.rep ? "representative" : who === deal.sarraf ? "sarraf" : null;
    if (!role) return reply.code(404).send({ error: "no such deal" });
    const base = {
      id: deal.id,
      role,
      direction: deal.direction,
      usdt: str(deal.usdt),
      status: deal.status,
      createdAt: deal.createdAt,
      endedAt: deal.endedAt,
      sarraf: sarrafLabel(deal.sarraf),
      representative: deal.rep ? { handle: deps.handleOf(deal.rep) } : null,
      hasCard: deal.hasCard,
    };
    if (role === "customer") return base;
    // The other side sees the customer's checked name, who checked it and when.
    const n = checkedName(db, key, deal.customer, deps.homeOf(deal.customer));
    const customer = {
      handle: deps.handleOf(deal.customer),
      checkedName: n && { name: n.name, by: sarrafLabel(n.sarraf), method: n.method, checkedAt: n.checkedAt },
    };
    if (role === "sarraf") return { ...base, customer: { ...customer, address: deal.customer }, representativeAddress: deal.rep };
    return { ...base, customer };
  });

  app.get("/toman/deals/:id/card", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!key) return noKey(reply);
    const deal = getDeal(db, (req.params as { id: string }).id);
    // The customer already has it on the phone; nobody else gets it.
    if (!deal || (who !== deal.sarraf && who !== deal.rep)) return reply.code(404).send({ error: "no such deal" });
    if (deal.status === "ended" || deal.status === "cancelled") return reply.code(410).send({ error: "the deal is over" });
    // A QR sale releases its card only once the hawala is in the escrow (GET /toman/sales/:id/card).
    const sale = db.prepare("SELECT state FROM toman_sales WHERE id = ?").get(deal.id) as { state: string } | undefined;
    if (sale && sale.state !== "funded" && sale.state !== "sent") return reply.code(404).send({ error: "no card to show" });
    const card = dealCard(db, key, deal.id);
    if (!card) return reply.code(404).send({ error: "no card on this deal" });
    reply.header("cache-control", "no-store");
    return { card };
  });

  const knownDeal = (dealId: bigint) => !!saleByEscrowId(db, dealId) || !!purchaseByEscrowId(db, dealId) || !!orderByEscrowId(db, dealId);
  const hasReceipt = (flow: number, ref: string, part: number) =>
    !!(flow === 1
      ? db.prepare("SELECT 1 FROM toman_receipts WHERE sale = ?").get(ref)
      : flow === 2
        ? db.prepare("SELECT 1 FROM toman_purchase_receipts WHERE purchase = ? AND by = 'customer'").get(ref)
        : db.prepare("SELECT 1 FROM toman_order_receipts WHERE order_id = ? AND idx = ?").get(ref, part));
  // Who must say whether toman arrived, by when, and their reminders (toman-answers.ts).
  const answers = registerTomanAnswers(app, {
    db,
    chain: deps.answers ?? null,
    reader: deps.reader,
    notify: deps.notify,
    now,
    scanFrom: deps.floatScanFrom ?? 0n,
    known: knownDeal,
    sarrafOfRep: (account) => getRep(db, account)?.sarraf,
    describe: (r) => {
      const ctx = dealContext(db, key, r.dealId);
      if (!ctx) return null;
      return {
        flow: ctx.flow,
        ref: ctx.ref,
        as: r.confirmer === ctx.customer ? "customer" : r.confirmer === ctx.sarraf ? "sarraf" : "representative",
        toman: ctx.partToman(r.partId, r.amount)?.toString() ?? null,
        // Marked sent from outside the app: there is nothing to look at but the bank.
        hasReceipt: hasReceipt(ctx.flow, ctx.ref, r.partId),
        // A transfer this representative already sent back: silence would still release the hawala.
        sentBack: ctx.flow === 2 && !!purchaseByEscrowId(db, r.dealId)?.back,
      };
    },
    handleOf: deps.handleOf,
  });

  const sales = registerTomanSaleRoutes(app, {
    db,
    d,
    key,
    reader: deps.reader,
    homeOf: deps.homeOf,
    isCertified: deps.isCertified,
    isSarraf: deps.isSarraf,
    sarrafName: deps.sarrafName,
    handleOf: deps.handleOf,
    escrow: deps.escrow ?? null,
    now,
    limited,
    answers,
    onLinked: deps.onLinked,
    searching: (...x) => opened.searching(...x),
  });

  const purchases = registerTomanPurchaseRoutes(app, {
    db,
    d,
    key,
    reader: deps.reader,
    homeOf: deps.homeOf,
    isCertified: deps.isCertified,
    sarrafName: deps.sarrafName,
    handleOf: deps.handleOf,
    escrow: deps.escrow ?? null,
    now,
    limited,
    answers,
    onLinked: deps.onLinked,
    floatScanFrom: deps.floatScanFrom,
  });
  const orders = registerTomanOrderRoutes(app, {
    db,
    d,
    key,
    reader: deps.reader,
    homeOf: deps.homeOf,
    isCertified: deps.isCertified,
    isSarraf: deps.isSarraf,
    sarrafName: deps.sarrafName,
    handleOf: deps.handleOf,
    escrow: deps.escrow ?? null,
    now,
    limited,
    answers,
    onLinked: deps.onLinked,
    searching: (...x) => opened.searching(...x),
  });
  registerTomanSettleRoutes(app, {
    db,
    d,
    key,
    reader: deps.reader,
    sarrafName: deps.sarrafName,
    handleOf: deps.handleOf,
    escrow: deps.escrow ?? null,
    isSarraf: deps.isSarraf,
    now,
    limited,
    entryView,
  });

  const opened = openedScan({
    db,
    escrow: deps.escrow ?? null,
    from: deps.floatScanFrom ?? 0n,
    now,
    known: (id) => !!saleByEscrowId(db, id) || orders.known(id) || purchases.known(id),
    flows: [sales.scanFlow, orders.scanFlow],
  });
  const syncDeal = async (dealId?: bigint) => {
    if (dealId === undefined)
      await opened.scan().catch((e) => console.log(`[toman] search for unreported deals: ${(e as Error).message.split("\n")[0]?.slice(0, 120)}`));
    if (dealId === undefined || saleByEscrowId(db, dealId)) await sales.syncAll(dealId);
    if (dealId === undefined || purchases.known(dealId)) await purchases.syncAll(dealId);
    if (dealId === undefined || orders.known(dealId)) await orders.syncAll(dealId);
  };
  const disputes = registerTomanDisputeRoutes(app, {
    db,
    d,
    key,
    reader: deps.reader,
    homeOf: deps.homeOf,
    isSarraf: deps.isSarraf,
    sarrafName: deps.sarrafName,
    handleOf: deps.handleOf,
    chain: deps.disputes ?? null,
    verifier,
    known: knownDeal,
    syncDeal,
    scanFrom: deps.floatScanFrom ?? 0n,
    now,
    limited,
    answers,
    relay: deps.relay,
  });

  /** Delete shared cards and receipts `receiptMonths` after their deal ended (server.ts runs it hourly). */
  return {
    purge: () => {
      const settings = loadTomanSettings(db);
      // Receipts first: they find their deal by its end, which purging the card does not change.
      return (
        purgeReceipts(db, settings, now(), AVG_MONTH_S) +
        purgePurchaseReceipts(db, settings, now(), AVG_MONTH_S) +
        purgeHandoverReceipts(db, settings.receiptMonths, now(), AVG_MONTH_S) +
        purgeOrders(db, settings, now(), AVG_MONTH_S) +
        purgeEvidence(db, now() - settings.receiptMonths * AVG_MONTH_S) +
        purgeEnded(db, settings, now())
      );
    },
    /** Flow 1 sales, flow 2 purchases and large orders all follow the escrow. */
    syncSales: syncDeal,
    /** Disputes follow it too (new ones from the escrow's events, open ones re-read). */
    syncDisputes: (dealId?: bigint) => disputes.syncAll(dealId),
    /** Who must answer by when, and their reminders. */
    syncAnswers: () => answers.sync(),
    knownDeal,
  };
}

// ------------------------------------------------------------------ views

function figuresView(f: Figures) {
  return {
    held: str(f.held),
    onItsWay: str(f.onItsWay),
    readyToPay: str(f.readyToPay),
    reserved: str(f.reserved),
    handingOver: str(f.handingOver),
    notInPayingAccounts: str(f.notInPayingAccounts),
    sendableToday: str(f.sendableToday),
    receiveRoom: str(f.receiveRoom),
    stopReceiving: f.stopReceiving,
    commissionEarned: str(f.commissionEarned),
    bankFeesRepaid: str(f.bankFeesRepaid),
    unsigned: f.unsigned,
    accounts: f.accounts.map((a) => ({
      id: a.id,
      balance: str(a.balance),
      onItsWay: str(a.onItsWay),
      canSendToday: str(a.canSendToday),
      sentToday: str(a.sentToday),
      sentThisMonth: str(a.sentThisMonth),
    })),
    settle: f.settle && { amount: str(f.settle.amount), due: f.settle.due, progress: str(f.settle.progress), confirmed: str(f.settle.confirmed), state: f.settle.state },
  };
}

const accountView = (a: RepAccount) => ({
  id: a.id,
  bank: a.bank,
  kind: a.kind,
  receives: a.receives,
  pays: a.pays,
  hasCard: a.hasCard,
  hasSheba: a.hasSheba,
  hasNumber: a.hasNumber,
  nickname: a.nickname,
});

function overridesView(r: Rep) {
  return JSON.parse(JSON.stringify(r.limits, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

/** A representative (a shop) never sees addresses: sides are named, not shown. */
function entryView(e: Entry, sarraf: boolean) {
  const sideOf = (a: string) => (a === e.rep ? "representative" : a === e.sarraf ? "sarraf" : "other");
  return {
    seq: e.seq,
    hash: e.hash,
    kind: e.kind,
    amount: str(e.amount),
    account: e.account,
    toAccount: e.toAccount,
    method: e.method,
    ref: e.ref,
    usdt: str(e.usdt),
    rate: str(e.rate),
    createdAt: e.createdAt,
    proposedBy: sideOf(e.proposer),
    signedBy: { representative: e.signedBy.includes(e.rep), sarraf: e.signedBy.includes(e.sarraf) },
    // Buying toman with hawala read on chain: the hawala arriving stands for the sarraf's signature.
    onChain: e.onChain === true,
    fact: e.fact === true,
    // Three days without an answer counted as receipt: whoever signs should know nobody confirmed it.
    unconfirmed: e.unconfirmed === true,
    ...(sarraf ? { representativeAddress: e.rep, prevHash: e.prevHash } : {}),
  };
}

/** Re-verify the chain and every stored co-signature (smart accounts ask the chain). */
export async function auditLedger(db: DB, d: Deployment, verifier: TypedDataVerifier, rep: string) {
  const entries = entriesOf(db, rep);
  let chain: { ok: true } | { ok: false; seq: number } = { ok: true };
  try {
    verifyChain(entries, d);
  } catch (e) {
    chain = { ok: false, seq: e instanceof LedgerTampered ? e.seq : 0 };
  }
  const bad: number[] = [];
  const sigs = ledgerSignatures(db, rep);
  for (const [i, s] of sigs.entries()) {
    const typed = buildTomanLedgerSignTypedData(
      { party: s.signer as `0x${string}`, representative: rep as `0x${string}`, entries: s.hashes as `0x${string}`[], issuedAt: BigInt(s.issuedAt) },
      d.chainId,
      d.guard as `0x${string}`,
    );
    if (!(await verifySigned(verifier, s.signer, typed, s.signature))) bad.push(i);
  }
  // Every "signed" mark must be backed by a signature record over that hash by that signer.
  const marks = db
    .prepare("SELECT s.hash, s.signer, g.hashes, g.signer AS g_signer FROM toman_ledger_signed s LEFT JOIN toman_ledger_sigs g ON g.id = s.sig_id JOIN toman_ledger l ON l.hash = s.hash WHERE l.rep = ?")
    .all(rep.toLowerCase()) as { hash: string; signer: string; hashes: string | null; g_signer: string | null }[];
  const unbacked = marks.filter((m) => !m.hashes || m.g_signer !== m.signer || !(JSON.parse(m.hashes) as string[]).includes(m.hash)).length;
  return { chain, signatures: sigs.length, badSignatures: bad.length, unbackedMarks: unbacked, ok: chain.ok && bad.length === 0 && unbacked === 0 };
}
