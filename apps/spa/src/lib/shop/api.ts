/** Client for the indexer's /shop routes, and the escrow's on-chain actions. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import type { Hex } from "viem";
import { shopEscrowAbi, shopNoteHash, type ShopStatus } from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, rampSessionHeaders } from "@/lib/ramp-session";
import { useTx } from "@/lib/v1d/use-v1d";
import { SHOP_ESCROW_ADDRESS } from "./flag";

export type ShopRole = "buyer" | "shop" | "sarraf" | "maintainer";

export interface ShopStepRow {
  status: ShopStatus;
  at: number;
  by: ShopRole | null;
  toBuyer: string;
  text: string | null;
}

export interface ShopOrderRow {
  id: number;
  role: ShopRole;
  buyerHandle: string | null;
  shopHandle: string | null;
  trancheId: string;
  amount: string;
  shipDays: number;
  status: ShopStatus;
  since: number;
  toBuyer: string;
  details: string | null;
  /** False: the maintainer may rule without waiting. */
  sarrafCanJudge: boolean;
  steps: ShopStepRow[];
}

export interface ShopMe {
  /** Chain time, seconds. */
  now: number;
  orders: ShopOrderRow[];
  shop: { shipDays: number } | null;
  shops: { handle: string | null; address: Hex; shipDays: number }[];
  owed: { trancheId: string; amount: string }[];
}

export const ZERO_HASH = `0x${"0".repeat(64)}` as Hex;

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...rampSessionHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) clearRampSession();
  if (!res.ok) throw new Error(`shop ${res.status}`);
  return (await res.json()) as T;
}

export function useShopMe() {
  const { address } = useAccount();
  const session = useRampSession();
  return useQuery({
    queryKey: ["shop-me", address],
    enabled: !!address,
    refetchInterval: 5_000,
    retry: false,
    queryFn: () => session.wrap(() => call<ShopMe>("/shop/me")),
  });
}

/** Keep a text off chain and get the hash that goes on chain for it. */
export function useShopNote() {
  const session = useRampSession();
  return async (text: string): Promise<Hex> => {
    const t = text.trim();
    if (!t) return ZERO_HASH;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const salt = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    await session.ensure();
    await call("/shop/notes", { salt, text: t });
    return shopNoteHash(salt, t);
  };
}

/** One escrow write; the lists refetch once it is mined. */
export function useShopTx() {
  const tx = useTx();
  const qc = useQueryClient();
  async function act(functionName: string, args: readonly unknown[]) {
    const hash = await tx.send({ address: SHOP_ESCROW_ADDRESS, abi: shopEscrowAbi, functionName, args });
    if (hash) void qc.invalidateQueries({ queryKey: ["shop-me"] });
    return hash;
  }
  return { ...tx, act };
}

/** The contract's refusals a person can do something about. */
export function shopErrorKey(error: string | undefined) {
  if (error?.includes("save recovery words")) return "errWords" as const;
  if (error?.includes("ship days changed")) return "errShipDays" as const;
  if (error?.includes("not a shop")) return "errNotShop" as const;
  if (error?.includes("too late")) return "errTooLate" as const;
  if (error?.includes("tank empty") || error?.includes("AA33")) return "errTank" as const;
  return "errGeneric" as const;
}
