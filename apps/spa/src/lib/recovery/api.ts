/** The indexer's recovery endpoints (services/indexer/src/recovery-routes.ts). */
import { INDEXER_URL } from "@/lib/indexer";
import { rampSessionHeaders } from "@/lib/ramp-session";

async function call<T>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, {
    ...(body === undefined ? { headers } : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${res.status} ${(json as { error?: string } | null)?.error ?? path}`);
  return json as T;
}

export interface QueueRow {
  id: string;
  account: `0x${string}`;
  handle: string | null;
  x: `0x${string}`;
  y: `0x${string}`;
  createdAt: number;
  contactsUpdatedAt: number | null;
  sarraf: string | null;
  optedIn: boolean;
  done: boolean;
  startedReadyAt: number | null;
  cancelled: boolean;
  sarrafRequestReadyAt: number | null;
}

export interface RequestStatus {
  state: "gone" | "review" | "started" | "done" | "rejected" | "cancelled";
  account?: `0x${string}`;
  readyAt?: number;
}

export const recoveryApi = {
  byKey: (key: string) => call<{ accounts: { account: `0x${string}`; kind: number }[] }>(`/recovery/by-key/${key}`),
  config: () => call<{ available: boolean }>("/recovery/dovizir/config"),
  contactsStart: (b: object) => call<{ challenge: string }>("/recovery/dovizir/contacts/start", b),
  contactsConfirm: (b: object) => call<{ ok: true }>("/recovery/dovizir/contacts/confirm", b),
  contactsRemove: (b: object) => call<{ ok: true }>("/recovery/dovizir/contacts/remove", b),
  start: (b: object) => call<{ challenge: string }>("/recovery/dovizir/start", b),
  request: (b: object) => call<{ ticket: string }>("/recovery/dovizir/request", b),
  status: (ticket: string) => call<RequestStatus>("/recovery/dovizir/status", undefined, { "x-recovery-ticket": ticket }),
  /** Needs a read session (useRampSession().wrap). */
  queue: () => call<{ requests: QueueRow[] }>("/recovery/dovizir/queue", undefined, rampSessionHeaders()),
  reject: (id: string) => call<{ ok: true }>("/recovery/dovizir/reject", { id }, rampSessionHeaders()),
};
