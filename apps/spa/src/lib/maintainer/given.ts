/**
 * The details a sarraf gave, on the page of its business check. A check is about
 * ONE version of them: `details-N` names it, and a check opened for another
 * reason is about the version first shown here. Anything newer has its own check.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, useSignTypedData } from "wagmi";
import {
  buildBusinessChangeRequestTypedData,
  getChainId,
  getProtocolGuard,
  type BusinessDetailsReply,
  type MaintainerDecision,
} from "@dovizir/sdk";
import { rampSessionFor } from "@/lib/ramp-session";
import { BusinessError, sendProblem } from "@/lib/v1d/business";
import { businessCall } from "@/lib/v1d/use-business";

/** The version a check is about, if its ref names one. */
export const versionNamed = (ref: string): number | null => {
  const n = /^details-(\d{1,9})$/.exec(ref)?.[1];
  return n ? Number(n) : null;
};

/** Why a request for a change was not stored. */
export const askProblem = (e: unknown): "changed" | "clock" | "other" =>
  e instanceof BusinessError && e.status === 409 && e.error === "the details have changed" ? "changed"
  : sendProblem(e) === "clock" ? "clock"
  : "other";

export type Given = ReturnType<typeof useGiven>;

export function useGiven(d: MaintainerDecision, enabled: boolean) {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const qc = useQueryClient();
  // Under "maintainer-decisions": signing in again reads this again too.
  const queryKey = ["maintainer-decisions", "given", d.subject, address];
  const read = async (): Promise<BusinessDetailsReply> => {
    if (!rampSessionFor(address, 0)) throw new BusinessError(401);
    return businessCall(`/${d.subject}`);
  };
  const q = useQuery({ queryKey, enabled: enabled && !!address && !!d.subject, refetchInterval: 20_000, retry: false, queryFn: read });

  const named = versionNamed(d.ref);
  const [first, setFirst] = useState<number | null>(null);
  const version = q.data?.version;
  useEffect(() => {
    if (version !== undefined) setFirst((was) => was ?? version);
  }, [version]);
  const about = named ?? first;
  const keep = async (r: BusinessDetailsReply): Promise<number> => {
    await qc.cancelQueries({ queryKey });
    qc.setQueryData(queryKey, r);
    return r.version;
  };
  /** Asks the server now, and puts the answer on the screen. */
  const readVersion = async () => keep(await read());

  return {
    reply: q.data,
    unread: q.isError,
    /** The version this check is about; null until it is known. */
    about,
    changed: about !== null && version !== undefined && version !== about,
    readVersion,
    /** Tells the server that the version this check is about is on the screen, and returns the newest one. */
    record: async (): Promise<number> => {
      if (!about) return readVersion(); // nothing was ever given
      try {
        return await keep(await businessCall("/seen", { sarraf: d.subject, version: about }));
      } catch (e) {
        if (e instanceof BusinessError && e.status === 409) return readVersion();
        throw e;
      }
    },
    /** Signs what has to change, for the version this check is about. */
    ask: async (text: string): Promise<void> => {
      if (!address || !d.subject || about === null) throw new Error("not ready");
      const issuedAt = Math.floor(Date.now() / 1000);
      const request = { reviewer: address, sarraf: d.subject, version: about, text };
      const typed = buildBusinessChangeRequestTypedData({ ...request, issuedAt: BigInt(issuedAt) }, getChainId(), getProtocolGuard());
      const signature = await signTypedDataAsync(typed as never);
      await keep(await businessCall("/request", { request: { ...request, issuedAt }, signature }));
    },
  };
}
