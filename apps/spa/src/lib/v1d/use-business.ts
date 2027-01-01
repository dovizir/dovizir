import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, useSignTypedData } from "wagmi";
import {
  buildBusinessDetailsTypedData,
  getChainId,
  getProtocolGuard,
  NO_BUSINESS_DETAILS,
  type BusinessDetails,
  type BusinessDetailsReply,
} from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, rampSessionFor, rampSessionHeaders } from "@/lib/ramp-session";
import { BusinessError } from "./business";

/** The server's answer to a read or a note (both with the live session) or to a signed request; also for whoever checks the business. */
export async function businessCall(path: string, body?: unknown): Promise<BusinessDetailsReply> {
  const res = await fetch(`${INDEXER_URL}/business-details${path}`, {
    ...(body === undefined
      ? { headers: rampSessionHeaders() }
      : { method: "POST", headers: { ...rampSessionHeaders(), "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) return (await res.json()) as BusinessDetailsReply;
  if (res.status === 401 && body === undefined) clearRampSession();
  const said = (await res.json().catch(() => null)) as { error?: string; fields?: BusinessError["fields"] } | null;
  throw new BusinessError(res.status, said?.error, said?.fields);
}

/**
 * The connected sarraf's own details. Reading needs its read session: one that
 * the desk opened is used as soon as it is there, but only `open()` (a tap)
 * asks for a signature. When it runs out, what was read stays on the screen.
 */
export function useBusinessDetails() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const session = useRampSession();
  const qc = useQueryClient();
  const queryKey = ["business-details", address];
  const q = useQuery({
    queryKey,
    enabled: !!address,
    retry: 0,
    // Somebody may approve it, or ask for a change, while this is open. Every 3 s: only a look for the session.
    refetchInterval: ({ state }) => (state.data || state.error ? 60_000 : 3_000),
    queryFn: () => (rampSessionFor(address) ? businessCall(`/${address}`) : (qc.getQueryData<BusinessDetailsReply>(queryKey) ?? null)),
  });

  /** Signs and sends; null deletes. The answer is what now stands on the server. */
  async function send(details: BusinessDetails | null): Promise<void> {
    if (!address) throw new Error("not connected");
    const issuedAt = Math.floor(Date.now() / 1000);
    const update = { ...(details ?? NO_BUSINESS_DETAILS), sarraf: address, action: details ? ("set" as const) : ("delete" as const) };
    const typed = buildBusinessDetailsTypedData({ ...update, issuedAt: BigInt(issuedAt) }, getChainId(), getProtocolGuard());
    const signature = await signTypedDataAsync(typed as never);
    const reply = await businessCall("", { update: { ...update, issuedAt }, signature });
    await qc.cancelQueries({ queryKey }); // an older answer must not land on top of this one
    qc.setQueryData(queryKey, reply);
  }

  return {
    reply: q.data ?? undefined,
    open: async () => {
      await session.ensure();
      const r = await q.refetch();
      if (r.error) throw r.error;
    },
    send,
  };
}
