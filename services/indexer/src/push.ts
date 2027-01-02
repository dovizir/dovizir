/**
 * Web push (RFC 8030 + VAPID RFC 8292, payloads encrypted aes128gcm RFC 8291)
 * so desks and customers learn about order events without keeping the app
 * open. BEST EFFORT on purpose: Google's FCM endpoints may be filtered in
 * Iran, so nothing in the product waits on a push, and a send never runs in
 * a request path (see the queue below).
 *
 *   GET    /push/key        the VAPID public key (503 while push is off)
 *   POST   /push/subscribe  { endpoint, keys: { p256dh, auth } }   read session
 *   DELETE /push/subscribe  { endpoint }                           read session
 *
 * Privacy: a payload is `{ "t": <type>, "id"?: <order/rfq id>, "at"?: <unix
 * time> }` and nothing else (`at`: a deadline, toman reminders only): no
 * amount, name, bank text or address ever leaves for Google/Mozilla/Apple. The
 * app fetches the details (with its own session) after the click.
 *
 * SSRF: the indexer POSTs to whatever URL a browser hands it, so endpoints
 * are https-only, default port, no credentials, no IP literals, a known push
 * service host (PUSH_ENDPOINT_HOSTS overrides; "*" = any public host), and the
 * send agent refuses to connect to a host that RESOLVES to a private address
 * (DNS rebinding).
 */
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import type { FastifyInstance } from "fastify";
import webpush from "web-push";
import { z } from "zod";
import { MAINTAINER_PUSH_TYPES } from "@dovizir/sdk";
import type { DB } from "./db.js";
import { tokenBucket } from "./rate-limit.js";

// ------------------------------------------------------------------ types

/**
 * Desk events are `desk-*` (they open desk routes); the rest go to customers.
 * The SPA's service worker maps each to a route (apps/spa/src/lib/push-routes.ts).
 */
export const PUSH_TYPES = [
  "desk-rfq", // a new RFQ addressed to the desk
  "desk-accepted", // a customer accepted a quote (order id)
  "desk-receipt", // the customer uploaded a bank receipt (order id)
  "desk-iou", // the customer reported the IOU sent (order id)
  "desk-join", // a new join request
  "desk-rejected", // the customer cancelled an order (order id)
  "quote", // a firm quote answered the customer's RFQ (rfq id)
  "bank", // the desk shared its bank details (order id)
  "settled", // order settled (order id)
  "rejected", // order rejected by the desk (order id)
  "joined", // the desk approved the membership (on-chain MemberAdded)
  "recovery", // recovery STARTED on the account (on-chain RecoveryInitiated)
  "device-added", // a passkey or backup key became an owner of the account (on-chain AddOwner)
  "toman-answer", // the toman was marked sent: answer before `at`, or the hawala is released (<deal>-<part>)
  "toman-answer-dispute", // the same, but silence opens a dispute (cash, or no receipt with its code)
  "toman-answer-owner", // to the sarraf whose hawala it is: its representative has not answered, and `at` comes near
  "toman-counted", // nobody answered in time: it counts as received, but "not received" still stops it until the payout
  "toman-released", // nobody answered in time: it counted as received, and the hawala is paid out
  "recovery-contacts", // the phone/email used for recovery was set, moved or removed
] as const;
/** PUSH_TYPES go to customers and desks; the maintainer app's two are its own (sdk/maintainer.ts). */
export type PushType = (typeof PUSH_TYPES)[number] | (typeof MAINTAINER_PUSH_TYPES)[number];

/** Fire-and-forget. Never throws, never awaits a network call. */
export type Notifier = (account: string, type: PushType, id?: string, opts?: { once?: string; /** A deadline (unix seconds). */ at?: number }) => void;

export interface PushSubscriptionRow {
  endpoint: string;
  account: string;
  p256dh: string;
  auth: string;
}

/** What a sender call needs; `webpush.sendNotification` fits it. */
export type PushSender = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  opts: { TTL: number; urgency: "normal" | "high"; topic?: string },
) => Promise<{ statusCode: number }>;

/** At most this many subscriptions (devices/browsers) per account. */
export const MAX_SUBS_PER_ACCOUNT = 5;
/**
 * Storage bound. A read session costs one signature from ANY key (per-IP
 * rate limited), and each key may hold MAX_SUBS_PER_ACCOUNT rows, so without
 * these a key-spraying client could grow push_subscriptions without limit.
 */
export const MAX_SUBSCRIPTIONS_TOTAL = 250_000;
/** POST /push/subscribe per client IP: a real browser subscribes once. */
export const SUBSCRIBE_RATE = { burst: 20, perSecond: 0.1 };
/** Chain-event pushes only for events this recent (a fresh resync stays silent). */
export const CHAIN_PUSH_MAX_AGE_S = 3600;

// --------------------------------------------------------------- payloads

const ID_RE = /^[A-Za-z0-9-]{1,80}$/;

/** The ONLY thing that leaves the box: a type, an opaque record id and a deadline. */
export function pushPayload(type: PushType, id?: string, at?: number): string {
  return JSON.stringify({ t: type, ...(id && ID_RE.test(id) ? { id } : {}), ...(Number.isSafeInteger(at) ? { at } : {}) });
}

type SendOptions = { TTL: number; urgency: "normal" | "high"; topic?: string };

/** Recovery alerts outlive a phone that is off for a few days; the rest are stale after a day. */
function sendOptions(type: PushType): SendOptions {
  // `topic`: repeats that waited for a phone that was off arrive as one.
  if (type === "maintainer-urgent") return { TTL: 86400, urgency: "high", topic: type };
  if (type === "maintainer-daily") return { TTL: 86400, urgency: "normal", topic: type };
  return type === "recovery" || type === "device-added" || type === "recovery-contacts"
    ? { TTL: 7 * 86400, urgency: "high" }
    : type.startsWith("toman-answer") || type === "toman-counted"
      ? { TTL: 86400, urgency: "high" } // the next reminder follows within a day; a counted part can still be stopped
      : { TTL: 86400, urgency: "normal" };
}

// ------------------------------------------------------------- endpoints

/** Host suffixes of the browser push services (Chrome/Samsung/Opera, Firefox, Edge, Safari). */
export const DEFAULT_PUSH_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "notify.windows.com",
  "push.apple.com",
];

export function parseHostList(env: string | undefined): string[] | "*" {
  if (env === undefined || env.trim() === "") return DEFAULT_PUSH_HOSTS;
  if (env.trim() === "*") return "*";
  return env.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/** The 8 hextets of an IPv6 address (dotted-quad tail allowed), or null. */
function hextets(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    s = s.slice(0, v4.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (x: string) => (x === "" ? [] : x.split(":").map((h) => parseInt(h, 16)));
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const out = [...head, ...Array(fill).fill(0), ...tail];
  return out.length === 8 && out.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? out : null;
}

const v4Of = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

/**
 * Loopback, private, link-local, CGNAT, multicast, reserved, documentation;
 * IPv6 ULA/link-local/site-local/multicast, and every form that embeds an
 * IPv4 address (v4-mapped, v4-compatible, SIIT, NAT64, 6to4, Teredo).
 */
export function isPrivateIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (kind === 6) {
    const h = hextets(ip);
    if (!h) return true;
    const zero = (n: number) => h.slice(0, n).every((x) => x === 0);
    if (zero(6)) return true; // ::, ::1, deprecated v4-compatible ::a.b.c.d
    if (zero(5) && h[5] === 0xffff) return isPrivateIp(v4Of(h[6], h[7])); // v4-mapped
    if (zero(4) && h[4] === 0xffff && h[5] === 0) return true; // SIIT ::ffff:0:a.b.c.d
    if (h[0] === 0x64 && h[1] === 0xff9b) return true; // NAT64 (64:ff9b::/96, 64:ff9b:1::/48)
    if (h[0] === 0x2002) return isPrivateIp(v4Of(h[1], h[2])); // 6to4
    if (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0xdb8)) return true; // Teredo, documentation
    if (h[0] === 0x100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
    return (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0 || (h[0] & 0xff00) === 0xff00;
  }
  return true; // not an IP at all: refuse
}

/** null when `raw` is an acceptable push endpoint, else the reason. */
export function checkEndpoint(raw: string, hosts: string[] | "*" = DEFAULT_PUSH_HOSTS): string | null {
  if (raw.length > 1024) return "endpoint too long";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "endpoint is not a URL";
  }
  if (u.protocol !== "https:") return "endpoint must be https";
  if (u.username || u.password) return "endpoint must not carry credentials";
  if (u.port && u.port !== "443") return "endpoint must use the default port";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  // IP literals (any range) never name a push service; this also rules out
  // every private/loopback/metadata address written as a number.
  if (net.isIP(host.replace(/^\[|\]$/g, "")) || /^[0-9.]+$/.test(host) || /^0x/i.test(host))
    return "endpoint must be a host name, not an IP address";
  if (!host.includes(".") || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host))
    return "endpoint host is not public";
  if (hosts !== "*" && !hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    return "endpoint is not a known push service";
  return null;
}

/**
 * An https agent whose DNS lookup refuses private addresses, so a public name
 * that resolves (or rebinds) to 127.0.0.1 / 10.x / 169.254.169.254 is never
 * connected to.
 */
export function safeAgent(): https.Agent {
  const lookup = ((hostname: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return cb(err);
      const list = addrs as dns.LookupAddress[];
      if (!list.length || list.some((a) => isPrivateIp(a.address)))
        return cb(Object.assign(new Error(`push endpoint ${hostname} resolves to a private address`), { code: "EPRIVATE" }));
      if (options.all) cb(null, list);
      else cb(null, list[0].address, list[0].family);
    });
  }) as unknown as typeof dns.lookup;
  return new https.Agent({ keepAlive: true, maxSockets: 8, lookup } as https.AgentOptions);
}

// ------------------------------------------------------------ VAPID keys

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

function readEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * The deployment's VAPID key pair. Env (VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY,
 * which the stack scripts source from the secrets file) wins; else `file`;
 * else a fresh pair is generated and APPENDED to `file` (mode 600), next to
 * the directory pepper. Losing it means every browser must re-subscribe.
 */
export function loadOrCreateVapid(
  file: string,
  env: Record<string, string | undefined> = process.env,
  generate: () => VapidKeys = () => webpush.generateVAPIDKeys(),
): VapidKeys {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)
    return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  const f = readEnvFile(file);
  if (f.VAPID_PUBLIC_KEY && f.VAPID_PRIVATE_KEY) return { publicKey: f.VAPID_PUBLIC_KEY, privateKey: f.VAPID_PRIVATE_KEY };
  const k = generate();
  const block =
    `# Web-push VAPID keys: generated by the indexer on first start. Back up with this file;\n` +
    `# losing them only forces every browser to re-subscribe (no funds or data at stake).\n` +
    `VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}\n`;
  if (existsSync(file)) {
    const cur = readFileSync(file, "utf8");
    appendFileSync(file, (cur.endsWith("\n") || cur === "" ? "" : "\n") + block);
  } else {
    writeFileSync(file, block, { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return k;
}

// ------------------------------------------------------------------ store

export function initPushSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint   TEXT PRIMARY KEY,
      account    TEXT NOT NULL,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS push_subscriptions_account ON push_subscriptions(account);
    -- chain events are re-scanned every poll (reorg window): push each once
    CREATE TABLE IF NOT EXISTS push_once (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS push_once_at ON push_once(at);
  `);
}

export function subscriptionsOf(db: DB, account: string): PushSubscriptionRow[] {
  return db
    .prepare(`SELECT endpoint, account, p256dh, auth FROM push_subscriptions WHERE account = ? ORDER BY created_at`)
    .all(account.toLowerCase()) as PushSubscriptionRow[];
}

/**
 * Upsert (dedup by endpoint: one browser = one row). An endpoint stays BOUND
 * to the account that first subscribed it: a row of another account is never
 * taken over here (the route answers 409; its owner must unsubscribe, or the
 * browser re-subscribes, which mints a new endpoint). Keeps the account at <= MAX_SUBS_PER_ACCOUNT by
 * evicting its oldest rows, so reinstalling the app never locks anyone out.
 */
export function saveSubscription(db: DB, s: PushSubscriptionRow, now: number): void {
  const account = s.account.toLowerCase();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO push_subscriptions (endpoint, account, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,
         auth=excluded.auth, created_at=excluded.created_at
       WHERE push_subscriptions.account = excluded.account`,
    ).run(s.endpoint, account, s.p256dh, s.auth, now);
    db.prepare(
      `DELETE FROM push_subscriptions WHERE account = ? AND endpoint NOT IN (
         SELECT endpoint FROM push_subscriptions WHERE account = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
    ).run(account, account, MAX_SUBS_PER_ACCOUNT);
  })();
}

export function deleteSubscription(db: DB, endpoint: string): void {
  db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).run(endpoint);
}

/** true the first time `key` is seen (then remembered for a week). */
export function firstTime(db: DB, key: string, now: number): boolean {
  db.prepare(`DELETE FROM push_once WHERE at < ?`).run(now - 7 * 86400);
  return db.prepare(`INSERT OR IGNORE INTO push_once (key, at) VALUES (?, ?)`).run(key, now).changes === 1;
}

// ------------------------------------------------------------------ queue

interface Job {
  sub: PushSubscriptionRow;
  payload: string;
  opts: SendOptions;
  attempt: number;
  due: number; // ms
  /** Outcome sink of a tracked delivery (deliver()). */
  report?: (o: "ok" | "transient" | "permanent") => void;
}

/** Per-device outcome of a tracked delivery. */
export interface DeliveryResult {
  devices: number;
  ok: number;
  /** Gave up after the retries on 429/5xx/network errors: worth trying again later. */
  transient: number;
  /** Pruned (404/410) or refused (other 4xx). */
  permanent: number;
}

export interface PushServiceOpts {
  db: DB;
  sender: PushSender;
  /** seconds */
  now?: () => number;
  concurrency?: number;
  /** Delay before retry n (ms); its length + 1 = max attempts. */
  backoffMs?: number[];
  maxQueue?: number;
  log?: (m: string) => void;
}

export interface PushService {
  notify: Notifier;
  /** Resolves once nothing is queued or in flight (tests, shutdown). */
  idle(): Promise<void>;
  /**
   * Like notify(), but resolves with each device's outcome once every send
   * has finished (retries included), so a caller can persist "delivered"
   * only after the fact (recovery alerts, recovery-alerts.ts).
   */
  deliver(account: string, type: PushType, id?: string): Promise<DeliveryResult>;
  stats(): { queued: number; inFlight: number; sent: number; pruned: number; dropped: number };
}

/**
 * The background sender: notify() only reads the account's rows and queues
 * jobs; a pump sends them a few at a time off the request path. 404/410 =
 * the browser unsubscribed: the row is pruned. 429/5xx/network errors retry
 * with backoff (an FCM route that is filtered just times out and gives up).
 * Other 4xx are dropped. The queue is in memory and bounded: pushes are a
 * convenience, and a restart losing a few is acceptable.
 */
export function createPushService(o: PushServiceOpts): PushService {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const concurrency = o.concurrency ?? 4;
  const backoff = o.backoffMs ?? [10_000, 60_000, 300_000];
  const maxQueue = o.maxQueue ?? 10_000;
  const log = o.log ?? (() => {});
  const queue: Job[] = [];
  let inFlight = 0;
  let timer: NodeJS.Timeout | null = null;
  let waiters: Array<() => void> = [];
  const counts = { sent: 0, pruned: 0, dropped: 0 };

  const settleIdle = () => {
    if (queue.length === 0 && inFlight === 0) {
      const w = waiters;
      waiters = [];
      w.forEach((f) => f());
    }
  };

  function schedule() {
    if (timer) return;
    const next = queue.reduce((m, j) => Math.min(m, j.due), Infinity);
    if (next === Infinity) return;
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, Math.max(0, next - Date.now()));
    timer.unref?.();
  }

  function pump() {
    while (inFlight < concurrency) {
      const t = Date.now();
      const i = queue.findIndex((j) => j.due <= t);
      if (i === -1) break;
      const [job] = queue.splice(i, 1);
      inFlight++;
      void send(job).finally(() => {
        inFlight--;
        pump();
        settleIdle();
      });
    }
    schedule();
  }

  async function send(job: Job) {
    const { sub } = job;
    try {
      await o.sender({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, job.payload, job.opts);
      counts.sent++;
      job.report?.("ok");
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) {
        try {
          deleteSubscription(o.db, sub.endpoint);
        } catch {
          /* store closed */
        }
        counts.pruned++;
        job.report?.("permanent");
        return;
      }
      const retryable = code === undefined || code === 429 || code >= 500;
      if (retryable && job.attempt < backoff.length) {
        queue.push({ ...job, due: Date.now() + backoff[job.attempt], attempt: job.attempt + 1 });
        return;
      }
      counts.dropped++;
      job.report?.(retryable ? "transient" : "permanent");
      log(`push dropped (${code ?? (e as Error).message ?? "error"}) for ${new URL(sub.endpoint).host}`);
    }
  }

  const notify: Notifier = (account, type, id, opts) => {
    try {
      // Subscriptions first: anyone can emit a log for an address nobody subscribed to, and it must not cost a write.
      const subs = subscriptionsOf(o.db, account);
      if (!subs.length) return;
      if (opts?.once && !firstTime(o.db, opts.once, now())) return;
      const payload = pushPayload(type, id, opts?.at);
      for (const sub of subs) {
        if (queue.length >= maxQueue) {
          counts.dropped++;
          continue;
        }
        queue.push({ sub, payload, opts: sendOptions(type), attempt: 0, due: Date.now() });
      }
      setImmediate(pump);
    } catch (e) {
      log(`push notify failed: ${(e as Error).message}`);
    }
  };

  const deliver = (account: string, type: PushType, id?: string): Promise<DeliveryResult> =>
    new Promise((resolve) => {
      const r: DeliveryResult = { devices: 0, ok: 0, transient: 0, permanent: 0 };
      let subs: PushSubscriptionRow[];
      try {
        subs = subscriptionsOf(o.db, account);
      } catch {
        return resolve(r);
      }
      r.devices = subs.length;
      if (!subs.length) return resolve(r);
      let left = subs.length;
      const report = (x: "ok" | "transient" | "permanent") => {
        r[x]++;
        if (--left === 0) resolve(r);
      };
      const payload = pushPayload(type, id);
      for (const sub of subs) queue.push({ sub, payload, opts: sendOptions(type), attempt: 0, due: Date.now(), report });
      setImmediate(pump);
    });

  return {
    notify,
    deliver,
    idle: () =>
      new Promise<void>((r) => {
        waiters.push(r);
        setImmediate(settleIdle);
      }),
    stats: () => ({ queued: queue.length, inFlight, ...counts }),
  };
}

/** The real sender: VAPID-signed, aes128gcm-encrypted, 15 s timeout, SSRF-safe agent. */
export function webPushSender(vapid: VapidKeys, subject: string): PushSender {
  const agent = safeAgent();
  return (sub, payload, opts) =>
    webpush.sendNotification(sub, payload, {
      ...opts,
      vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      contentEncoding: "aes128gcm",
      timeout: 15_000,
      agent,
    });
}

// ----------------------------------------------------------------- routes

const b64url = (min: number, max: number) =>
  z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/).refine((s) => {
    const n = Buffer.from(s, "base64url").length;
    return n >= min && n <= max;
  }, "bad key length");

const subscribeBody = z.object({
  endpoint: z.string().min(1).max(1024),
  keys: z.object({ p256dh: b64url(65, 65), auth: b64url(16, 16) }),
  /** Optional: must be the session's own account. */
  account: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  expirationTime: z.number().nullable().optional(),
});
const unsubscribeBody = z.object({ endpoint: z.string().min(1).max(1024) });

export function registerPushRoutes(
  app: FastifyInstance,
  deps: {
    db: DB;
    /** The read-session reader from registerRampRoutes. */
    reader: (req: { headers: Record<string, unknown> }) => string | null;
    /** null = push is off (no secrets file): /push/key answers 503. */
    publicKey: string | null;
    hosts?: string[] | "*";
    now?: () => number;
    /** Test seams: per-IP subscribe bucket and the table cap. */
    subscribeRate?: { burst: number; perSecond: number };
    maxTotal?: number;
  },
): void {
  const { db, reader } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const hosts = deps.hosts ?? DEFAULT_PUSH_HOSTS;
  const unauth = { error: "sign in first: POST /session/challenge, then /session" };
  const off = { error: "push notifications are not configured" };
  const bucket = tokenBucket({ ...(deps.subscribeRate ?? SUBSCRIBE_RATE), now });
  const maxTotal = deps.maxTotal ?? MAX_SUBSCRIPTIONS_TOTAL;

  app.get("/push/key", async (_req, reply) => {
    if (!deps.publicKey) return reply.code(503).send(off);
    return { publicKey: deps.publicKey, max: MAX_SUBS_PER_ACCOUNT };
  });

  app.post("/push/subscribe", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!deps.publicKey) return reply.code(503).send(off);
    const b = subscribeBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    if (b.data.account && b.data.account.toLowerCase() !== who)
      return reply.code(403).send({ error: "you can only subscribe your own account" });
    const bad = checkEndpoint(b.data.endpoint, hosts);
    if (bad) return reply.code(400).send({ error: bad });
    const rl = bucket((req as { ip?: string }).ip ?? "?");
    if (!rl.ok) return reply.code(429).header("retry-after", String(rl.retryAfter)).send({ error: "too many subscriptions, retry later" });
    const known = db.prepare(`SELECT account FROM push_subscriptions WHERE endpoint = ?`).get(b.data.endpoint) as
      | { account: string }
      | undefined;
    // Binding: whoever learns an endpoint (a capability URL) must not re-point
    // it at their own account, silencing its owner's alerts (recovery!).
    if (known && known.account !== who)
      return reply.code(409).send({ error: "this push endpoint belongs to another account: unsubscribe it there, or re-subscribe this browser" });
    if (!known && (db.prepare(`SELECT count(*) AS n FROM push_subscriptions`).get() as { n: number }).n >= maxTotal)
      return reply.code(503).send({ error: "push is at capacity, retry later" });
    saveSubscription(db, { endpoint: b.data.endpoint, account: who, p256dh: b.data.keys.p256dh, auth: b.data.keys.auth }, now());
    return reply.code(201).send({ ok: true, devices: subscriptionsOf(db, who).length });
  });

  app.delete("/push/subscribe", async (req, reply) => {
    const who = reader(req);
    if (!who) return reply.code(401).send(unauth);
    const b = unsubscribeBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message ?? "bad request" });
    const row = db.prepare(`SELECT account FROM push_subscriptions WHERE endpoint = ?`).get(b.data.endpoint) as
      | { account: string }
      | undefined;
    if (!row) return { ok: true, removed: false };
    if (row.account !== who) return reply.code(403).send({ error: "not your subscription" });
    deleteSubscription(db, b.data.endpoint);
    return { ok: true, removed: true };
  });
}
