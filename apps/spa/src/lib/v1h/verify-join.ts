import { buildJoinRequestTypedData } from "@dovizir/sdk";
import type { Address, Hex } from "viem";

export interface JoinRow {
  account: Address;
  name: string;
  issuedAt?: number;
  signature?: Hex;
  /** The account's JoinSarraf consent; MemberRegistry checks it when used. */
  consent?: { deadline: number; signature: Hex };
}

/**
 * The indexer is only a mailbox: before a desk may add a member it checks that
 * the ACCOUNT itself signed this request for THIS desk (ERC-1271/6492 through
 * the chain). The sarraf in the message is the desk's own address, never one
 * the indexer names. Anything doubtful is false.
 */
export async function verifyJoinRequest(
  row: JoinRow,
  desk: Address,
  chainId: number,
  guard: Address,
  verify: (args: never) => Promise<boolean>,
): Promise<boolean> {
  if (!row.signature || !row.issuedAt) return false;
  try {
    const typed = buildJoinRequestTypedData(
      { account: row.account, sarraf: desk, name: row.name, issuedAt: BigInt(row.issuedAt) },
      chainId,
      guard,
    );
    return (await verify({ ...typed, address: row.account, signature: row.signature } as never)) === true;
  } catch {
    return false;
  }
}
