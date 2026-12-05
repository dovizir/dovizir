/**
 * The join queue's signed messages (off-chain, indexer-served; no
 * verifyingContract — pinned by name/version/chainId like rates.ts).
 *
 *  - JoinRequest: a new account asks a sarraf to approve it. Signed by the
 *    ACCOUNT (passkey smart account → ERC-1271/6492), so nobody can queue an
 *    account they don't control.
 *  - DeskAccess: a short-lived (10 min) proof that the caller IS the sarraf;
 *    required to read or dismiss its queue (names are personal data).
 */
import type { Address } from "viem";
import { getChainId } from "./chain";

export const MEMBERS_DOMAIN_NAME = "Dovizir Members";
export const MEMBERS_DOMAIN_VERSION = "1";
export const DESK_ACCESS_TTL_SECONDS = 600;

export interface JoinRequest {
  account: Address;
  sarraf: Address;
  name: string; // what the desk sees in the queue; max 64 chars
  issuedAt: bigint; // unix seconds
}

export interface DeskAccess {
  sarraf: Address;
  purpose: "members-queue";
  issuedAt: bigint;
}

const domain = (chainId: number) => ({ name: MEMBERS_DOMAIN_NAME, version: MEMBERS_DOMAIN_VERSION, chainId });

export function buildJoinRequestTypedData(r: JoinRequest, chainId: number = getChainId()) {
  return {
    domain: domain(chainId),
    types: {
      JoinRequest: [
        { name: "account", type: "address" },
        { name: "sarraf", type: "address" },
        { name: "name", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "JoinRequest" as const,
    message: r,
  };
}

export function buildDeskAccessTypedData(a: DeskAccess, chainId: number = getChainId()) {
  return {
    domain: domain(chainId),
    types: {
      DeskAccess: [
        { name: "sarraf", type: "address" },
        { name: "purpose", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "DeskAccess" as const,
    message: a,
  };
}
