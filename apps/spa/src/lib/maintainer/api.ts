/** The decision inbox's reads: who may look (the chain says), and what waits (the server says). */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, usePublicClient } from "wagmi";
import type { MaintainerDecisionsReply } from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, rampSessionFor, rampSessionHeaders } from "@/lib/ramp-session";
import { guardAbi, registryAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { rolesOf } from "./decisions";

/** signin: no session, or it ended. denied: signed in as somebody else. */
export type InboxProblem = "signin" | "denied" | "unreachable";

export class InboxError extends Error {
  constructor(readonly problem: InboxProblem) {
    super(problem);
  }
}

export const problemOf = (status: number): InboxProblem =>
  status === 401 ? "signin" : status === 403 ? "denied" : "unreachable";

async function call<T>(path: string, method: "GET" | "POST" = "GET"): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${INDEXER_URL}${path}`, { method, headers: rampSessionHeaders(), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new InboxError("unreachable");
  }
  if (res.status === 401) clearRampSession();
  if (!res.ok) throw new InboxError(problemOf(res.status));
  try {
    return (await res.json()) as T;
  } catch {
    throw new InboxError("unreachable"); // an app page instead of an answer
  }
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** Both roles are addresses on the chain, so the screen does not depend on the server for them. */
export function useRoles() {
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  return useQuery({
    queryKey: ["maintainer-roles", address],
    enabled: !!address && !!pc,
    refetchInterval: 60_000,
    refetchOnReconnect: true, // off by default with networkMode "always"
    retry: 1,
    networkMode: "always",
    queryFn: async () => {
      const [maintainer, approver] = await Promise.all([
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "maintainer" }),
        pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "businessApprover" }),
      ]);
      return rolesOf(address!, { maintainer, approver });
    },
  });
}

/**
 * Asks for no signature by itself: with a hardware wallet an unexpected request
 * is a fright. Without a session it fails as `signin` and the page has a button.
 */
export function useDecisions(state: "open" | "closed", enabled: boolean) {
  const { address } = useAccount();
  return useQuery({
    queryKey: ["maintainer-decisions", state, address],
    enabled: enabled && !!address,
    refetchInterval: 20_000,
    refetchOnReconnect: true,
    retry: false,
    networkMode: "always",
    queryFn: async () => {
      if (!rampSessionFor(address, 0)) throw new InboxError("signin");
      const r = await call<MaintainerDecisionsReply>(`/maintainer/decisions?state=${state}`);
      if (!Array.isArray(r?.decisions)) throw new InboxError("unreachable");
      return r;
    },
  });
}

export function useInboxActions() {
  const session = useRampSession();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["maintainer-decisions"] });
  return {
    refresh,
    signIn: async () => {
      await session.ensure();
      await refresh();
    },
    acknowledge: async (id: string) => {
      await call(`/maintainer/decisions/${encodeURIComponent(id)}/ack`, "POST");
      await refresh();
    },
  };
}
