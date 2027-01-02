/**
 * Web push, client side. BEST EFFORT: FCM may be filtered in Iran, a browser
 * may not support push, the user may say no. Nothing in the app waits on it;
 * every call here has a timeout and every failure is a quiet state, never a
 * thrown error into a page.
 *
 * Flow (all from one user gesture on the "Notify me" toggle):
 *   Notification.requestPermission → pushManager.subscribe(VAPID key from the
 *   indexer) → read session (one passkey prompt at most) → POST /push/subscribe.
 * The service worker (public/push-sw.js) renders the PII-free payload with the
 * strings this module stores in Cache Storage (syncPushStrings).
 */
import { INDEXER_URL } from "./indexer";
import { rampSessionHeaders } from "./ramp-session";

export const PUSH_STRINGS_CACHE = "dovizir-push-v1";
export const PUSH_STRINGS_URL = "/__push/strings.json";

/** Catalogue keys of v1push.n (one per indexer push type, plus `generic`). */
export const PUSH_STRING_KEYS = [
  "deskRfq", "deskAccepted", "deskReceipt", "deskSent", "deskJoin", "deskRejected",
  "quote", "bank", "settled", "rejected", "joined", "recovery", "device", "recoveryContacts",
  // The bodies of the first three carry {time}: the service worker puts the release time in.
  "tomanAnswer", "tomanAnswerDispute", "tomanAnswerOwner", "tomanCounted", "tomanReleased", "generic",
] as const;
export type PushStringKey = (typeof PUSH_STRING_KEYS)[number];
/** The maintainer app's two alerts (catalogue: maintainer.push). */
export const MAINTAINER_PUSH_KEYS = ["maintainerUrgent", "maintainerDaily"] as const;
type MaintainerPushKey = (typeof MAINTAINER_PUSH_KEYS)[number];
export interface PushStrings {
  locale: string;
  dir: "rtl" | "ltr";
  n: Record<PushStringKey | MaintainerPushKey, { title: string; body: string }>;
}

export type PushState = "unsupported" | "unavailable" | "denied" | "off" | "on";

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}

/** The active service worker registration, or null (dev server, blocked SW, slow start). */
async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null;
  try {
    return await withTimeout(navigator.serviceWorker.ready, 4000);
  } catch {
    return null;
  }
}

/** The indexer's VAPID public key, or null when push is off or unreachable. */
export async function pushKey(): Promise<string | null> {
  try {
    const res = await withTimeout(fetch(`${INDEXER_URL}/push/key`), 6000);
    if (!res.ok) return null;
    const j = (await res.json()) as { publicKey?: string };
    return typeof j.publicKey === "string" && j.publicKey ? j.publicKey : null;
  } catch {
    return null;
  }
}

export function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameKey(sub: PushSubscription, key: string): boolean {
  const k = sub.options?.applicationServerKey;
  if (!k) return false;
  const a = new Uint8Array(k);
  const b = b64urlToBytes(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Current state for this browser (no prompt, no network beyond GET /push/key). */
export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const [reg, key] = await Promise.all([registration(), pushKey()]);
  if (!reg || !key) return "unavailable";
  try {
    const sub = await reg.pushManager.getSubscription();
    return sub && Notification.permission === "granted" && sameKey(sub, key) ? "on" : "off";
  } catch {
    return "off";
  }
}

async function send(method: "POST" | "DELETE", body: unknown): Promise<boolean> {
  return (await sendStatus(method, body)) === "ok";
}

/** "ok", "taken" (409: the endpoint is bound to another account) or "failed". */
async function sendStatus(method: "POST" | "DELETE", body: unknown): Promise<"ok" | "taken" | "failed"> {
  try {
    const res = await withTimeout(
      fetch(`${INDEXER_URL}/push/subscribe`, {
        method,
        headers: { "content-type": "application/json", ...rampSessionHeaders() },
        body: JSON.stringify(body),
      }),
      8000,
    );
    return res.ok ? "ok" : res.status === 409 ? "taken" : "failed";
  } catch {
    return "failed";
  }
}

/**
 * Turn push on. MUST be called from a click handler: the permission prompt
 * comes first, while the gesture is fresh. `ensureSession` signs in to the
 * indexer (useRampSession().ensure) if no read session is live.
 */
export async function enablePush(ensureSession: () => Promise<void>, strings: PushStrings): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  let perm: NotificationPermission;
  try {
    perm = await Notification.requestPermission();
  } catch {
    return "unavailable";
  }
  if (perm === "denied") return "denied";
  if (perm !== "granted") return "off";
  const [reg, key] = await Promise.all([registration(), pushKey()]);
  if (!reg || !key) return "unavailable";
  await syncPushStrings(strings);
  let sub: PushSubscription;
  try {
    const old = await reg.pushManager.getSubscription();
    if (old && !sameKey(old, key)) await old.unsubscribe(); // the deployment's key changed
    sub =
      old && sameKey(old, key)
        ? old
        : await withTimeout(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(key) }), 15000);
  } catch {
    return "unavailable"; // push service unreachable (e.g. FCM filtered)
  }
  try {
    await ensureSession();
  } catch {
    return "off";
  }
  const j = sub.toJSON();
  const r = await sendStatus("POST", { endpoint: j.endpoint, keys: j.keys });
  if (r !== "taken") return r === "ok" ? "on" : "unavailable";
  // This browser's endpoint is bound to the account that used it before (shared
  // phone). Drop it (that account stops getting pushes here) and mint a new one.
  try {
    await sub.unsubscribe();
    const fresh = await withTimeout(
      reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(key) }),
      15000,
    );
    const f = fresh.toJSON();
    return (await send("POST", { endpoint: f.endpoint, keys: f.keys })) ? "on" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Turn push off for this browser: unsubscribe locally, then tell the indexer (best effort). */
export async function disablePush(ensureSession: () => Promise<void>): Promise<PushState> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  if (!sub) return "off";
  const endpoint = sub.endpoint;
  await sub.unsubscribe().catch(() => false);
  // A dead endpoint is pruned on the next send anyway (404/410); this is tidier.
  try {
    await ensureSession();
    await send("DELETE", { endpoint });
  } catch {
    /* fine */
  }
  return "off";
}

/** Store the locale's notification strings where the service worker reads them. */
export async function syncPushStrings(strings: PushStrings): Promise<void> {
  try {
    if (typeof caches === "undefined") return;
    const c = await caches.open(PUSH_STRINGS_CACHE);
    await c.put(PUSH_STRINGS_URL, new Response(JSON.stringify(strings), { headers: { "content-type": "application/json" } }));
  } catch {
    /* private mode, quota: the SW falls back to fa/en */
  }
}
