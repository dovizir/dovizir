/**
 * The ONE builder for every off-chain EIP-712 domain Dovizir signs (rates,
 * quotes, ramp auth, read sessions, members, admin).
 *
 * Each domain carries chainId AND verifyingContract = the deployment's
 * ProtocolGuard, so a signature made for one indexer/deployment (qa vs prod
 * on the same chain, or another chain) never verifies on another.
 * name/version keep the purposes apart; primaryType keeps messages apart.
 */
import type { Address } from "viem";

export interface DeploymentDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
}

export function deploymentDomain(name: string, version: string, chainId: number, guard: Address): DeploymentDomain {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`@dovizir/sdk: bad chainId ${chainId}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(guard ?? "")) throw new Error(`@dovizir/sdk: bad ProtocolGuard address "${guard}"`);
  return { name, version, chainId, verifyingContract: guard };
}
