/**
 * Handles and pay targets, OFF chain (the indexer holds them).
 *
 * The privacy rule: members and shops never see CELO addresses or on-chain
 * data; people are identified by @handle, name, phone or email. A public
 * on-chain handle registry would map every handle to a wallet for anyone, so
 * claims are signed messages the indexer stores, and only signed-in members
 * and sarrafs may resolve them.
 */
import { keccak256, toBytes, type Address } from "viem";
import { deploymentDomain } from "./domain";

export const DIRECTORY_DOMAIN_NAME = "Dovizir Directory";
export const DIRECTORY_DOMAIN_VERSION = "1";
/** A signed handle action is accepted this long, once. */
export const HANDLE_ACTION_TTL_SECONDS = 600;

export type HandleActionName = "claim" | "release" | "revoke";

export interface HandleAction {
  /** Who signs: the account itself, or its sarraf for "revoke". */
  signer: Address;
  /** Whose handle. */
  account: Address;
  handle: string;
  action: HandleActionName;
  issuedAt: bigint; // unix seconds
}

export function buildHandleActionTypedData(a: HandleAction, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain(DIRECTORY_DOMAIN_NAME, DIRECTORY_DOMAIN_VERSION, chainId, guard),
    types: {
      HandleAction: [
        { name: "signer", type: "address" },
        { name: "account", type: "address" },
        { name: "handle", type: "string" },
        { name: "action", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "HandleAction" as const,
    message: a,
  };
}

export const SARRAF_SLUG_RE = /^s-[0-9a-f]{12}$/;

/** 3–32 chars of [a-z0-9-]; no leading, trailing or doubled hyphen; not shaped like a sarraf slug. */
export function isValidHandle(h: string): boolean {
  return (
    /^[a-z0-9-]{3,32}$/.test(h) && !h.startsWith("-") && !h.endsWith("-") && !h.includes("--") && !SARRAF_SLUG_RE.test(h)
  );
}

/** A short-lived opaque pay target ("~…") for an account without a handle. */
export const PAY_TOKEN_RE = /^~[A-Za-z0-9_-]{22}$/;
export const PAY_TOKEN_TTL_SECONDS = 900;

/**
 * The name a sarraf goes by in links (/welcome?sarraf=<slug>, the desk's pay
 * code) and wherever it has no certified profile name. A sarraf's address is public on chain; the
 * slug just keeps it off members' screens.
 */
export function sarrafSlug(address: string): string {
  return `s-${keccak256(toBytes(address.toLowerCase())).slice(2, 14)}`;
}
