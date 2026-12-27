/** Donor pledge register (indexer pledges.ts). */
import { INDEXER_URL, privateGet } from "../indexer";
import { clearRampSession, rampSessionHeaders } from "../ramp-session";

export const PLEDGE_MAX_USD = 10_000_000;

export interface PledgeInput {
  name?: string;
  email: string;
  amountUsd: number;
  note?: string;
  consent: true;
}

export interface Pledge {
  id: number;
  createdAt: number;
  name: string | null;
  email: string;
  amountUsd: number;
  note: string | null;
}

/** Whole US dollars from what was typed ("1,500" is 1500); null if not that. */
export function parsePledgeUsd(typed: string): number | null {
  const s = typed.replace(/[\s,٬$]/g, "");
  if (!/^\d{1,9}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= PLEDGE_MAX_USD ? n : null;
}

/** "limit" when rate limited, "failed" for anything else that is not stored. */
export async function sendPledge(p: PledgeInput): Promise<"ok" | "limit" | "failed"> {
  try {
    const res = await fetch(`${INDEXER_URL}/pledges`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(p),
    });
    return res.status === 201 ? "ok" : res.status === 429 ? "limit" : "failed";
  } catch {
    return "failed";
  }
}

/** Maintainer only: call inside useRampSession().wrap. */
export const listPledges = () => privateGet<{ pledges: Pledge[]; totalUsd: number }>("/admin/pledges");

export async function deletePledge(id: number): Promise<void> {
  const res = await fetch(`${INDEXER_URL}/admin/pledges/${id}`, { method: "DELETE", headers: rampSessionHeaders() });
  if (res.status === 401) clearRampSession();
  if (!res.ok) throw new Error(`delete pledge: ${res.status}`);
}
