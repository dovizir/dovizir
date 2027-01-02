"use client";

import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient } from "wagmi";
import { parseAbiItem } from "viem";
import { ZERO_ADDRESS } from "@dovizir/sdk";
import { useAddresses } from "./use-addresses";
import { privateGet } from "../indexer";
import { rampSessionFor } from "../ramp-session";
import { loadActivity } from "./activity-source";

/** The other side, by name (indexer labels.ts). Never an address. */
export type ActivityParty =
  | { kind: "protocol" }
  /** A sealed payment that has not arrived yet. */
  | { kind: "waiting" }
  | { kind: "sarraf"; name: string | null; slug: string; handle: string | null }
  | { kind: "member"; handle: string | null };

export interface ActivityItem {
  /** Stable row key. */
  key: string;
  direction: "in" | "out";
  /** Absent on the no-sign-in glance, which has nobody to ask. */
  party?: ActivityParty;
  amount: bigint;
  blockNumber: bigint;
}

const transferSingle = parseAbiItem(
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
);

/**
 * The no-prompt glance (no live session, or the indexer unreachable): how far back to scan on the RPC, in
 * chunks that fit public RPC block-range caps (Celo's forno refuses > 5,000).
 */
const LOOKBACK_BLOCKS = 10_000n;
const CHUNK_BLOCKS = 2_000n;

/** Wire shape of GET /member/:addr/activity (bigints as strings). */
interface IndexerTransfer {
  ref: string;
  direction: "in" | "out";
  party: ActivityParty;
  amount: string;
  blockNumber: number;
}

/**
 * Recent IOU transfers touching the connected account (mints count as "in").
 * NEVER starts a sign-in (no passkey prompt on the home screen): the indexer's
 * full history is used only while a read session is already live (from
 * another action, or the card's "Show recent activity" button); otherwise a
 * no-prompt RPC glance at the last few hours, with `full: false`.
 */
export function useActivity(limit = 10) {
  const { address } = useAccount();
  const { addresses, deployed } = useAddresses();
  const publicClient = usePublicClient();
  const live = !!rampSessionFor(address);

  return useQuery({
    queryKey: ["activity", addresses.iouToken, address, live],
    enabled: deployed && !!address && !!publicClient,
    refetchInterval: 30_000,
    queryFn: async (): Promise<{ items: ActivityItem[]; full: boolean }> => {
      if (!publicClient || !address) return { items: [], full: false };
      return loadActivity<ActivityItem>({
        sessionLive: () => !!rampSessionFor(address),
        fromIndexer: async () => {
          const { transfers } = await privateGet<{ transfers: IndexerTransfer[] }>(
            `/member/${address}/activity?limit=${limit}`,
          );
          return transfers.map((t) => ({
            key: t.ref,
            direction: t.direction,
            party: t.party,
            amount: BigInt(t.amount),
            blockNumber: BigInt(t.blockNumber),
          }));
        },
        fromRpc: async () => {
          const latest = await publicClient.getBlockNumber();
          const start = latest > LOOKBACK_BLOCKS ? latest - LOOKBACK_BLOCKS : 0n;
          const logs = [];
          for (let fromBlock = start; fromBlock <= latest; fromBlock += CHUNK_BLOCKS) {
            const end = fromBlock + CHUNK_BLOCKS - 1n;
            const toBlock = end < latest ? end : latest;
            const [incoming, outgoing] = await Promise.all([
              publicClient.getLogs({ address: addresses.iouToken, event: transferSingle, args: { to: address }, fromBlock, toBlock }),
              publicClient.getLogs({ address: addresses.iouToken, event: transferSingle, args: { from: address }, fromBlock, toBlock }),
            ]);
            logs.push(...incoming, ...outgoing);
          }
          return logs
            .filter((log) => log.args.value && log.args.value > 0n)
            .map((log): ActivityItem => {
              const isIncoming = log.args.to?.toLowerCase() === address.toLowerCase();
              const other = (isIncoming ? log.args.from : log.args.to) ?? ZERO_ADDRESS;
              return {
                key: `${log.transactionHash}-${log.logIndex}`,
                direction: isIncoming ? "in" : "out",
                // A cash-in is the sarraf sending its own tranche (or, on migrate, a mint).
                party:
                  other === ZERO_ADDRESS || (isIncoming && BigInt(other) === log.args.id)
                    ? { kind: "protocol" }
                    : undefined,
                amount: log.args.value ?? 0n,
                blockNumber: log.blockNumber,
              };
            })
            .sort((a, b) => (b.blockNumber > a.blockNumber ? 1 : -1))
            .slice(0, limit);
        },
      });
    },
  });
}
