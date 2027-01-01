/**
 * Maintainer console endpoints.
 *
 *   GET  /admin/sarrafs          every known sarraf: indexed book + stored profile
 *                                (only the certified ones without the maintainer's
 *                                read session: the others are by invitation only).
 *                                `small`: how many deposited under 1 USDT, have no
 *                                customer, no profile and nothing in the registry,
 *                                and so are counted instead of listed
 *   POST /admin/sarraf-profile   maintainer-signed name / logo / listed
 *   GET  /sarraf-logos/:file     uploaded logos (content-addressed)
 *
 * The write is authorised by a SarrafProfileUpdate (sdk/auth.ts) whose signer
 * must be the deployment's on-chain ProtocolGuard.maintainer() — read from the
 * chain, never configured — verified ERC-1271/6492/ECDSA-aware. Replay is
 * bounded twice: issuedAt must be fresh (±10 min) and strictly newer than the
 * last applied update for that sarraf, so an old signature cannot roll a
 * profile back.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ADMIN_AUTH_TTL_SECONDS,
  buildSarrafProfileUpdateTypedData,
  type TypedDataVerifier,
} from "@dovizir/sdk";
import { eventsWithoutPayments, lastEventTime, type DB } from "./db.js";
import { approvalOf, certStatus, sarrafPnl, sarrafSupply } from "./derive.js";
import { belowMinimum, sarrafLogs } from "./sarraf-logs.js";
import { verifierOf, verifySigned } from "./auth.js";
import {
  checkLogo,
  loadProfileStore,
  LOGO_FILE_RE,
  LOGO_MIME,
  logoDir,
  storeLogo,
  writeProfile,
} from "./profiles.js";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const signature = z.string().regex(/^0x(?:[0-9a-fA-F]{2}){65,4096}$/);
const httpsUrl = z.string().max(512).regex(/^https:\/\/[^\s"'<>]+$/);
const sha256Ref = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const profileBody = z.object({
  update: z.object({
    sarraf: address,
    name: z
      .string()
      .max(64)
      .refine((s) => s.trim().length > 0 && s === s.trim(), "name must be 1..64 chars, trimmed")
      // Control and bidi-override characters can make one name render as another.
      .refine((s) => !/[\u0000-\u001f\u007f‪-‮⁦-⁩]/.test(s), "name has control characters"),
    logo: z.union([z.literal(""), httpsUrl, sha256Ref]),
    listed: z.boolean(),
    issuedAt: z.union([z.string().regex(/^\d{1,12}$/), z.number().int().nonnegative()]),
  }),
  signature,
  logoUpload: z
    .object({ mime: z.string().max(32), dataBase64: z.string().max(400_000) })
    .optional(),
});

export interface AdminDeps {
  db: DB;
  chainId: number;
  chain?: TypedDataVerifier;
  /** The deployment's ProtocolGuard.maintainer(); null if it cannot be read. */
  maintainer: () => Promise<string | null>;
  /** That ProtocolGuard's address: the signed domain's verifyingContract. */
  guard: string;
  profilesPath: string;
  /** Read-session holder, or null. */
  reader?: (req: { headers: Record<string, unknown> }) => string | null;
  now?: () => number;
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const { db, chainId, profilesPath } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const verifier = verifierOf(deps.chain);

  app.get("/admin/sarrafs", async (req) => {
    const who = deps.reader?.(req) ?? null;
    const all = !!who && (await deps.maintainer().catch(() => null))?.toLowerCase() === who;
    const events = eventsWithoutPayments(db);
    const logs = sarrafLogs(events);
    const store = loadProfileStore(profilesPath);
    const t = Math.max(now(), lastEventTime(db));
    let small = 0;
    const sarrafs = [...new Set([...logs.known, ...Object.keys(store)])].flatMap((a) => {
      const log = logs.of(a);
      const certifiedOnChain = certStatus(log.registry, a, t);
      if (!all && !certifiedOnChain) return [];
      const memberCount = logs.members(a).length;
      if (!store[a] && !memberCount && belowMinimum(log, a)) {
        small++;
        return [];
      }
      const business = approvalOf(log.registry, a, t);
      return [
        {
          sarraf: a,
          certifiedOnChain,
          ...(business ? { business } : {}),
          supply: sarrafSupply(log.pool, a).toString(),
          memberCount,
          feesGenerated: sarrafPnl(log.pool, a).feesGenerated,
          profile: store[a] ?? null,
        },
      ];
    });
    return { all, sarrafs, ...(all ? { small } : {}) };
  });

  app.post("/admin/sarraf-profile", async (req, reply) => {
    const b = profileBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const u = b.data.update;
    const issuedAt = Number(u.issuedAt);
    if (Math.abs(now() - issuedAt) > ADMIN_AUTH_TTL_SECONDS) return reply.code(401).send({ error: "stale update" });

    // The logo the maintainer signed must be exactly the bytes uploaded.
    let upload: { sha256: string; ext: string; bytes: Buffer } | undefined;
    let keptLogo: string | undefined;
    if (u.logo.startsWith("sha256:") && !b.data.logoUpload) {
      // Keep a logo uploaded earlier (content-addressed, so the hash names it).
      const hex = u.logo.slice(7);
      const ext = Object.keys(LOGO_MIME).find((e) => existsSync(join(logoDir(profilesPath), `${hex}.${e}`)));
      if (!ext) return reply.code(400).send({ error: "logo upload missing" });
      keptLogo = `/sarraf-logos/${hex}.${ext}`;
    } else if (u.logo.startsWith("sha256:")) {
      if (!b.data.logoUpload) return reply.code(400).send({ error: "logo upload missing" });
      const bytes = Buffer.from(b.data.logoUpload.dataBase64, "base64");
      const c = checkLogo(b.data.logoUpload.mime, bytes);
      if (!c.ok) return reply.code(400).send({ error: c.error });
      if (`sha256:${c.sha256}` !== u.logo) return reply.code(400).send({ error: "logo does not match the signed hash" });
      upload = { sha256: c.sha256, ext: c.ext, bytes };
    } else if (b.data.logoUpload) {
      return reply.code(400).send({ error: "unexpected logo upload" });
    }

    let maintainer: string | null = null;
    try {
      maintainer = await deps.maintainer();
    } catch {
      maintainer = null;
    }
    if (!maintainer) return reply.code(503).send({ error: "maintainer unknown (chain unreachable)" });
    const typed = buildSarrafProfileUpdateTypedData(
      { sarraf: u.sarraf as `0x${string}`, name: u.name, logo: u.logo, listed: u.listed, issuedAt: BigInt(issuedAt) },
      chainId,
      deps.guard as `0x${string}`,
    );
    if (!(await verifySigned(verifier, maintainer, typed, b.data.signature)))
      return reply.code(401).send({ error: "signature is not the maintainer's" });

    // Monotonic per sarraf. Re-read after the await: the check and the write
    // below are synchronous, so two racing requests cannot both pass.
    const prev = loadProfileStore(profilesPath)[u.sarraf.toLowerCase()];
    if (prev && issuedAt <= prev.issuedAt) return reply.code(409).send({ error: "an equal or newer update is already applied" });

    let logo: string | undefined;
    if (upload) logo = storeLogo(profilesPath, upload.sha256, upload.ext, upload.bytes);
    else if (keptLogo) logo = keptLogo;
    else if (u.logo) logo = u.logo;
    const entry = { name: u.name, listed: u.listed, issuedAt, ...(logo ? { logo } : {}) };
    writeProfile(profilesPath, u.sarraf, entry);
    return reply.code(201).send({ ok: true, sarraf: u.sarraf.toLowerCase(), profile: entry });
  });

  app.get("/sarraf-logos/:file", async (req, reply) => {
    const { file } = req.params as { file: string };
    if (!LOGO_FILE_RE.test(file)) return reply.code(404).send({ error: "not found" });
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(logoDir(profilesPath), file));
    } catch {
      return reply.code(404).send({ error: "not found" });
    }
    return reply
      .header("content-type", LOGO_MIME[file.split(".")[1]])
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "public, max-age=31536000, immutable")
      .send(bytes);
  });
}
