/** "My sarraf does not use Dovizir" requests (indexer sarraf-requests.ts). */
import { INDEXER_URL, privateGet } from "../indexer";
import { clearRampSession, rampSessionHeaders } from "../ramp-session";

export interface SarrafRequestInput {
  city: string;
  sarrafName: string;
  sarrafContact: string;
  visitorContact: string;
  /** The visitor agreed that we tell the sarraf who asked. */
  mayTellSarraf: boolean;
  /** The spam trap: people never see this field. */
  topic: string;
}

/** Same as the indexer's limits. */
export const MAX = { city: 80, sarrafName: 100, sarrafContact: 200, visitorContact: 200 } as const;

export interface SarrafRequest {
  id: string;
  createdAt: number;
  contactedAt: number | null;
  /** null: the row does not open with the server's current key. */
  details: { city: string; sarrafName: string; sarrafContact: string | null; visitorContact: string | null; mayTellSarraf: boolean } | null;
}

/** The tick belongs to a contact: with the contact removed, it is gone too. */
export const withVisitorContact = <T extends { mayTellSarraf: boolean }>(r: T, visitorContact: string): T => ({
  ...r,
  visitorContact,
  mayTellSarraf: !!visitorContact.trim() && r.mayTellSarraf,
});

/** The first required field that is missing, as the indexer will judge it. */
export function missingField(r: Pick<SarrafRequestInput, "city" | "sarrafName">): "city" | "sarrafName" | null {
  const filled = (s: string) => /[\p{L}\p{N}]/u.test(s);
  return !filled(r.city) ? "city" : !filled(r.sarrafName) ? "sarrafName" : null;
}

export async function sendSarrafRequest(r: SarrafRequestInput): Promise<"ok" | "errLimit" | "errClosed" | "errFailed"> {
  try {
    const res = await fetch(`${INDEXER_URL}/sarraf-requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(r),
    });
    return res.status === 201 ? "ok" : res.status === 429 ? "errLimit" : res.status === 503 ? "errClosed" : "errFailed";
  } catch {
    return "errFailed";
  }
}

// Maintainer only: call these inside useRampSession().wrap.

export const listSarrafRequests = () => privateGet<{ accepting: boolean; requests: SarrafRequest[] }>("/admin/sarraf-requests");

async function change(path: string, init: RequestInit): Promise<void> {
  const res = await fetch(`${INDEXER_URL}/admin/sarraf-requests/${path}`, init);
  if (res.status === 401) clearRampSession();
  if (!res.ok) throw new Error(`sarraf request: ${res.status}`);
}

export const markContacted = (id: string, contacted: boolean) =>
  change(`${id}/contacted`, {
    method: "POST",
    headers: { "content-type": "application/json", ...rampSessionHeaders() },
    body: JSON.stringify({ contacted }),
  });

export const deleteSarrafRequest = (id: string) => change(id, { method: "DELETE", headers: rampSessionHeaders() });
