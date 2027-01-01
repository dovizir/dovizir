/** What the maintainer app reads from the chain itself, besides the indexed events. Reads only. */
import { getAbiItem, parseAbi, type PublicClient } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import type { ClaimState } from "./maintainer-decisions.js";
import type { RefusalChain } from "./maintainer-refusals.js";
import { costClaimViews } from "./ops-abi.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const approverView = parseAbi(["function businessApprover() view returns (address)"]);

/** Claims are paid oldest first, so more open ones than this need not be looked at until some are finished. */
export const CLAIMS_READ = 20;
/** Claims asked for at a time; finished ones among them make room for the next. */
const CLAIMS_PAGE = 20;
/** At most this many are asked for in one pass. Only the maintainer files claims, so this is far off. */
export const CLAIMS_SCAN = 500;

export interface MaintainerChain {
  head(): Promise<bigint>;
  headTime(): Promise<number>;
  /** SarrafRegistry.businessApprover(), null when nobody is named. */
  approver(): Promise<string | null>;
  /** The CostTreasury; null where there is none. */
  claims: {
    funds(): Promise<bigint>;
    /** The oldest claims neither withdrawn nor fully paid, in the order filed. */
    unsettled(): Promise<ClaimState[]>;
  } | null;
}

export function viemMaintainerChain(client: PublicClient, a: { sarrafRegistry: string; costTreasury: string }): MaintainerChain {
  const costs = { address: a.costTreasury as `0x${string}`, abi: costClaimViews } as const;
  return {
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    headTime: async () => Number((await client.getBlock({ blockTag: "latest" })).timestamp),
    async approver() {
      if (a.sarrafRegistry === ZERO) return null;
      const who = await client.readContract({ address: a.sarrafRegistry as `0x${string}`, abi: approverView, functionName: "businessApprover" });
      return who === ZERO ? null : who.toLowerCase();
    },
    claims:
      a.costTreasury === ZERO
        ? null
        : {
            funds: () => client.readContract({ ...costs, functionName: "funds" }),
            async unsettled() {
              const [first, count, period] = await Promise.all([
                client.readContract({ ...costs, functionName: "firstOpenClaim" }),
                client.readContract({ ...costs, functionName: "claimCount" }),
                client.readContract({ ...costs, functionName: "VOTING_PERIOD" }),
              ]);
              const read = (from: number, n: number) => Promise.all(
                Array.from({ length: n }, async (_, i) => {
                  const id = first + BigInt(from + i);
                  const [c, rejected] = await Promise.all([
                    client.readContract({ ...costs, functionName: "claimAt", args: [id] }),
                    client.readContract({ ...costs, functionName: "isRejected", args: [id] }),
                  ]);
                  return { id: Number(id), amount: c.amount, paid: c.paid, endsAt: Number(c.filedAt + period), rejected, withdrawn: c.withdrawn };
                }),
              );
              const waiting = Math.min(Number(count - first), CLAIMS_SCAN);
              const open: ClaimState[] = [];
              for (let from = 0; from < waiting && open.length < CLAIMS_READ; from += CLAIMS_PAGE) {
                for (const { withdrawn, ...c } of await read(from, Math.min(CLAIMS_PAGE, waiting - from)))
                  if (!withdrawn && c.paid < c.amount && open.length < CLAIMS_READ) open.push(c);
              }
              return open;
            },
          },
  };
}

export function viemRefusalChain(client: PublicClient, escrow: string, startBlock: bigint): RefusalChain {
  const address = escrow as `0x${string}`;
  const event = getAbiItem({ abi: tomanEscrowAbi, name: "JudgeRefused" });
  return {
    address: escrow,
    startBlock,
    async head() {
      const b = await client.getBlock({ blockTag: "latest" });
      return { number: b.number, timestamp: Number(b.timestamp) };
    },
    timeOf: async (blockNumber) => Number((await client.getBlock({ blockNumber })).timestamp),
    logs: async (fromBlock, toBlock) =>
      (await client.getLogs({ address, event, fromBlock, toBlock, strict: true })).map((l) => ({
        dealId: l.args.id.toString(),
        by: l.args.by,
        refused: l.args.refused,
        block: l.blockNumber,
        logIndex: l.logIndex,
      })),
  };
}
