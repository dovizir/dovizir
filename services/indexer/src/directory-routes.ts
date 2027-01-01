/**
 * The directory API: handles, pay targets and contact lookup, all OFF chain.
 *
 *   GET  /directory/me        own handle                        (session)
 *   POST /directory/handle    claim / release / revoke          (wallet signature; revoke: the sarraf or the maintainer)
 *   GET  /directory/handle/:handle   whose it is, to take it away  (session: maintainer)
 *   POST /directory/token     15-minute opaque pay target       (session)
 *   POST /directory/resolve   { q: @handle | ~token | phone | email }
 *                             (session of a member or sarraf; rate-limited)
 *   POST /directory/register  phone/email → account             (member's certified sarraf, or operator token)
 *   GET  /sarraf-slug/:slug   the sarraf behind an invite link  (public: sarraf addresses are)
 *
 * Resolve returns only what is needed to pay. The payer's app needs the
 * account address to build the transfer, so a technical payer can read it; the
 * app never shows it, and nothing maps a handle to an address for outsiders.
 *
 * Anybody can become a sarraf, so what others rely on (a phone number, an
 * email) takes a certified one, and a sarraf that has never been certified
 * shares smaller limits with its members (directory.ts).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  buildHandleActionTypedData,
  HANDLE_ACTION_TTL_SECONDS,
  isReservedHandle,
  isValidHandle,
  PAY_TOKEN_RE,
  SARRAF_SLUG_RE,
  sarrafSlug,
  type TypedDataVerifier,
} from "@dovizir/sdk";
import type { DB } from "./db.js";
import { consumeOnce, initAuthSchema, verifySigned } from "./auth.js";
import {
  accountOfContact,
  accountOfHandle,
  accountOfToken,
  claimHandle,
  createPayToken,
  handleOfAccount,
  looksLikeContact,
  registerContact,
  retireHandle,
  spendLookup,
} from "./directory.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const handleBody = z.object({
  action: z.object({
    signer: address,
    account: address,
    handle: z.string().max(32),
    action: z.enum(["claim", "release", "revoke"]),
    issuedAt: z.union([z.string().regex(/^\d{1,12}$/), z.number().int()]),
  }),
  signature: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/),
});

export interface DirectoryDeps {
  db: DB;
  chainId: number;
  guard: string;
  chain: TypedDataVerifier;
  now?: () => number; // seconds
  /** Read-session holder, or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  /** MemberRegistry.sarrafOf on-chain (zero = not a member). Throw = unknown, refused. */
  sarrafOf: (account: string) => Promise<string>;
  /** Certified or has members (a desk). */
  isSarraf: (account: string) => boolean;
  /** Certified now. */
  isCertified: (sarraf: string) => boolean;
  /** Certified now or at any time before. */
  everCertified: (sarraf: string) => boolean;
  maintainer: () => Promise<string | null>;
  /** Every sarraf address the indexer knows (for slugs). */
  sarrafs: () => string[];
  /** Certified profile name, or null. */
  sarrafName: (sarraf: string) => string | null;
  /** DIRECTORY_PEPPER: keys contact hashes. "" = contacts off. */
  pepper: string;
  adminToken?: string;
}

export function registerDirectoryRoutes(app: FastifyInstance, deps: DirectoryDeps): void {
  const { db } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  initAuthSchema(db);

  const signIn = { error: "sign in first" };
  const sponsor = async (account: string): Promise<string | null> => {
    const s = (await deps.sarrafOf(account)).toLowerCase();
    return s === ZERO ? null : s;
  };

  /** The sarraf whose small limits apply: `account`'s own (or itself), if it has never been certified. */
  const newSarrafOf = (account: string, home: string | null): string | null => {
    if (deps.everCertified(account)) return null;
    const s = home ?? (deps.isSarraf(account) ? account : null);
    return s && !deps.everCertified(s) ? s : null;
  };

  const view = (sarraf: string | null) => (sarraf ? { slug: sarrafSlug(sarraf), name: deps.sarrafName(sarraf) } : null);

  app.get("/directory/me", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(signIn);
    return { handle: handleOfAccount(db, who) };
  });

  app.post("/directory/handle", async (req, reply) => {
    const b = handleBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const a = {
      ...b.data.action,
      signer: b.data.action.signer as `0x${string}`,
      account: b.data.action.account as `0x${string}`,
      issuedAt: BigInt(b.data.action.issuedAt),
    };
    const signer = a.signer.toLowerCase();
    const account = a.account.toLowerCase();
    if (a.action !== "revoke" && signer !== account) return reply.code(403).send({ error: "sign for your own handle" });
    if (Math.abs(now() - Number(a.issuedAt)) > HANDLE_ACTION_TTL_SECONDS)
      return reply.code(401).send({ error: "stale signature" });
    const typed = buildHandleActionTypedData(a, deps.chainId, deps.guard as `0x${string}`);
    if (!(await verifySigned(deps.chain, a.signer, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature does not match" });
    let home: string | null;
    let mayRevoke = false;
    try {
      home = await sponsor(account);
      if (a.action === "revoke") mayRevoke = home === signer || (await deps.maintainer())?.toLowerCase() === signer;
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    if (a.action === "claim" && !home) return reply.code(403).send({ error: "not a member" });
    if (a.action === "revoke" && !mayRevoke) return reply.code(403).send({ error: "not this sarraf's member" });
    // Single-use: a captured release/claim cannot be replayed later.
    if (!consumeOnce(db, typed, Number(a.issuedAt) + HANDLE_ACTION_TTL_SECONDS, now()))
      return reply.code(409).send({ error: "signature already used" });

    if (a.action === "claim") {
      if (!isValidHandle(a.handle)) return reply.code(400).send({ error: "invalid handle" });
      if (isReservedHandle(a.handle)) return reply.code(409).send({ error: "reserved" });
      const r = claimHandle(db, account, a.handle, now(), newSarrafOf(account, home));
      if (r === "too-many" || r === "too-many-today") return reply.code(429).send({ error: r });
      if (r !== "ok") return reply.code(409).send({ error: r, handle: handleOfAccount(db, account) });
      return reply.code(201).send({ handle: a.handle });
    }
    // release / revoke retire exactly the handle that was signed for.
    if (!retireHandle(db, account, a.handle, signer, now())) return reply.code(404).send({ error: "no such handle" });
    return { handle: null };
  });

  // The maintainer's revoke names the account it signs about, also of somebody
  // without a sarraf now (whom /directory/resolve does not find).
  app.get("/directory/handle/:handle", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(signIn);
    let maintainer: string | undefined;
    try {
      maintainer = (await deps.maintainer())?.toLowerCase();
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    if (who !== maintainer) return reply.code(403).send({ error: "maintainer only" });
    const handle = (req.params as { handle: string }).handle.replace(/^@/, "").toLowerCase();
    const account = accountOfHandle(db, handle);
    return account ? { handle, account } : reply.code(404).send({ error: "not found" });
  });

  app.post("/directory/token", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(signIn);
    return createPayToken(db, who, now());
  });

  app.post("/directory/resolve", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(signIn);
    const b = z.object({ q: z.string().trim().min(1).max(200) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const q = b.data.q;
    const isToken = PAY_TOKEN_RE.test(q);
    let allowed: boolean;
    let newSarraf: string | null = null;
    try {
      const mine = await sponsor(who);
      allowed = !!mine || deps.isSarraf(who) || (await deps.maintainer())?.toLowerCase() === who;
      newSarraf = newSarrafOf(who, mine);
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    if (!allowed) return reply.code(403).send({ error: "members and sarrafs only" });
    // Counted BEFORE looking up, so misses spend budget too (anti-enumeration).
    // A token or a desk's code was shown by its owner; nobody guesses one.
    const newcomer = newSarraf && !isToken && !SARRAF_SLUG_RE.test(q) ? { sarraf: newSarraf, contact: looksLikeContact(q) } : null;
    if (!spendLookup(db, who, req.ip, now(), newcomer)) return reply.code(429).send({ error: "rate limited" });

    let account: string | null = null;
    if (isToken) account = accountOfToken(db, q, now());
    // A desk's printed pay code names the sarraf itself.
    else if (SARRAF_SLUG_RE.test(q)) account = deps.sarrafs().find((s) => sarrafSlug(s) === q)?.toLowerCase() ?? null;
    else if (looksLikeContact(q)) account = deps.pepper ? accountOfContact(db, deps.pepper, q) : null;
    else account = accountOfHandle(db, q.replace(/^@/, "").toLowerCase());
    if (!account) return reply.code(404).send({ error: "not found" });
    let home: string | null;
    try {
      home = await sponsor(account);
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    // A handle or contact of someone who left stops taking payments until a
    // sarraf adds them again. A token is the person showing it right now (a
    // new customer asking their sarraf to approve them), so it still resolves.
    if (!home && !isToken && !deps.isSarraf(account)) return reply.code(404).send({ error: "not found" });
    return {
      account,
      handle: handleOfAccount(db, account),
      sarraf: view(home ?? (deps.isSarraf(account) ? account : null)),
    };
  });

  app.post("/directory/register", async (req, reply) => {
    if (!deps.pepper) return reply.code(503).send({ error: "directory not configured" });
    const operator = !!deps.adminToken && req.headers["x-directory-admin"] === deps.adminToken;
    const who = deps.reader(req);
    if (!operator && !who) return reply.code(401).send(signIn);
    const b = z.object({ identifier: z.string().min(3).max(200), wallet: address }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    if (!looksLikeContact(b.data.identifier)) return reply.code(400).send({ error: "not a phone number or email" });
    if (operator) {
      registerContact(db, deps.pepper, b.data.identifier, b.data.wallet);
      return reply.code(201).send({ ok: true });
    }
    const before = accountOfContact(db, deps.pepper, b.data.identifier);
    try {
      if ((await sponsor(b.data.wallet)) !== who) return reply.code(403).send({ error: "not this sarraf's member" });
      // People pay a phone number on trust, so a newcomer may not say whose it is.
      if (!deps.isCertified(who!)) return reply.code(403).send({ error: "only a certified sarraf registers contacts" });
      // It may follow its own member to a new account, or somebody who has no
      // sarraf now. Never away from another sarraf or its member: the operator
      // settles who owns the number.
      if (before && before !== b.data.wallet.toLowerCase() && before !== who) {
        const home = await sponsor(before);
        if (home ? home !== who : deps.isSarraf(before)) return reply.code(409).send({ error: "belongs to another sarraf's member" });
      }
    } catch {
      return reply.code(503).send({ error: "chain unavailable" });
    }
    // Still the entry that was checked.
    if (accountOfContact(db, deps.pepper, b.data.identifier) !== before) return reply.code(409).send({ error: "changed meanwhile, try again" });
    registerContact(db, deps.pepper, b.data.identifier, b.data.wallet);
    return reply.code(201).send({ ok: true });
  });

  app.get("/sarraf-slug/:slug", async (req, reply) => {
    const slug = (req.params as { slug: string }).slug;
    const hit = SARRAF_SLUG_RE.test(slug) ? deps.sarrafs().find((s) => sarrafSlug(s) === slug) : undefined;
    if (!hit) return reply.code(404).send({ error: "not found" });
    return { address: hit.toLowerCase(), name: deps.sarrafName(hit) };
  });
}
