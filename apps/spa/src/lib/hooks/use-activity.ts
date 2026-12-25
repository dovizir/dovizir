"use client";

import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient } from "wagmi";
import { parseAbiItem } from "viem";
import { ZERO_ADDRESS, type Hex } from "@dovizir/sdk";
import { useAddresses } from "./use-addresses";
import { privateGet } from "../indexer";
import { rampSessionFor } from "../ramp-session";
import { loadActivity } from "./activity-source";

export interface ActivityItem {
  direction: "in" | "out";
  counterparty: Hex;
  amount: bigint;
  txHash: Hex;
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
  direction: "in" | "out";
  counterparty: Hex;
  amount: string;
  txHash: Hex;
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
            direction: t.direction,
            counterparty: t.counterparty,
            amount: BigInt(t.amount),
            txHash: t.txHash,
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
              return {
                direction: isIncoming ? "in" : "out",
                counterparty: (isIncoming ? log.args.from : log.args.to) ?? ZERO_ADDRESS,
                amount: log.args.value ?? 0n,
                txHash: log.transactionHash,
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
