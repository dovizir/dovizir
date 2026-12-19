/**
 * The join queue's signed messages (off-chain, indexer-served; the domain is
 * pinned to the deployment: chainId + verifyingContract = ProtocolGuard).
 *
 *  - JoinRequest: a new account asks a sarraf to approve it. Signed by the
 *    ACCOUNT (passkey smart account → ERC-1271/6492), so nobody can queue an
 *    account they don't control.
 *  - DeskAccess: a short-lived (10 min) proof that the caller IS the sarraf;
 *    required to read or dismiss its queue (names are personal data).
 */
import type { Address } from "viem";
import { deploymentDomain } from "./domain";

export const MEMBERS_DOMAIN_NAME = "Dovizir Members";
/** v2: + verifyingContract (ProtocolGuard). */
export const MEMBERS_DOMAIN_VERSION = "2";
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

/** The members domain (JoinRequest, DeskAccess, ShopMark). */
export const membersDomain = (chainId: number, guard: Address) =>
  deploymentDomain(MEMBERS_DOMAIN_NAME, MEMBERS_DOMAIN_VERSION, chainId, guard);

export function buildJoinRequestTypedData(r: JoinRequest, chainId: number, guard: Address) {
  return {
    domain: membersDomain(chainId, guard),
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

export function buildDeskAccessTypedData(a: DeskAccess, chainId: number, guard: Address) {
  return {
    domain: membersDomain(chainId, guard),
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
