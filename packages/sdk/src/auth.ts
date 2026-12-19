/**
 * Signed, short-lived authorisations for the indexer's write (and private-read)
 * endpoints. Off-chain EIP-712 messages like rates.ts / members.ts, every
 * domain pinned to the deployment (chainId + verifyingContract = ProtocolGuard,
 * see domain.ts) and each in its OWN name and primaryType, so a signature for
 * one purpose or one deployment can never verify for another.
 *
 * The indexer RE-BUILDS every message from the request context (route order
 * id, action, payload from the body); the client's claimed fields are never
 * trusted. Verification goes through the chain client, so passkey smart
 * accounts (ERC-1271, or ERC-6492 before deployment) and plain EOAs both work.
 *
 *  - RampAction:          the desk or the customer acts on one ramp order.
 *  - SarrafProfileUpdate: the maintainer sets a sarraf's name/logo/listing.
 *  - ShopMark:            a desk marks (or unmarks) one of its members as a shop.
 */
import type { Address } from "viem";
import { membersDomain } from "./members";
import { deploymentDomain } from "./domain";

export const RAMP_AUTH_DOMAIN_NAME = "Dovizir Ramp Auth";
/** v2: + verifyingContract (ProtocolGuard). */
export const RAMP_AUTH_DOMAIN_VERSION = "2";
export const ADMIN_DOMAIN_NAME = "Dovizir Admin";
export const ADMIN_DOMAIN_VERSION = "1";

/** Longest lifetime the indexer accepts for a RampAction (expiresAt - now). */
export const RAMP_AUTH_MAX_TTL_SECONDS = 600;
/** What the client asks for by default. */
export const RAMP_AUTH_TTL_SECONDS = 300;

export type RampAuthAction = "bank" | "receipt" | "iou-sent" | "confirm" | "reject" | "read-receipt";

export interface RampAction {
  party: Address; // who is acting: must be the order's sarraf or customer, per action
  orderId: string;
  action: RampAuthAction;
  /** What is being asserted: bank text, receipt sha256, tx hash, receipt id, or "". */
  payload: string;
  expiresAt: bigint; // unix seconds
}

export function buildRampActionTypedData(a: RampAction, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain(RAMP_AUTH_DOMAIN_NAME, RAMP_AUTH_DOMAIN_VERSION, chainId, guard),
    types: {
      RampAction: [
        { name: "party", type: "address" },
        { name: "orderId", type: "string" },
        { name: "action", type: "string" },
        { name: "payload", type: "string" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    primaryType: "RampAction" as const,
    message: a,
  };
}

/** Canonical payload of a bank-details action (both fields, empty when unset). */
export function rampBankPayload(b: { sarrafBank?: string; customerBank?: string }): string {
  return JSON.stringify({ sarrafBank: b.sarrafBank ?? "", customerBank: b.customerBank ?? "" });
}

export interface SarrafProfileUpdate {
  sarraf: Address;
  name: string;
  /** "" (none), an https URL, or "sha256:<hex>" of an uploaded image. */
  logo: string;
  listed: boolean;
  issuedAt: bigint; // unix seconds; must be fresh and strictly increase per sarraf
}

export const ADMIN_AUTH_TTL_SECONDS = 600;

/**
 * `guard` (the deployment's ProtocolGuard, whose maintainer() signs) pins the
 * signature to ONE deployment, so a qa and a production indexer on the same
 * chain cannot replay each other's updates.
 */
export function buildSarrafProfileUpdateTypedData(
  p: SarrafProfileUpdate,
  chainId: number,
  guard: Address,
) {
  return {
    domain: deploymentDomain(ADMIN_DOMAIN_NAME, ADMIN_DOMAIN_VERSION, chainId, guard),
    types: {
      SarrafProfileUpdate: [
        { name: "sarraf", type: "address" },
        { name: "name", type: "string" },
        { name: "logo", type: "string" },
        { name: "listed", type: "bool" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "SarrafProfileUpdate" as const,
    message: p,
  };
}

export interface ShopMark {
  sarraf: Address;
  member: Address;
  shop: boolean;
  issuedAt: bigint; // unix seconds; must be fresh and strictly increase per member
}

export function buildShopMarkTypedData(m: ShopMark, chainId: number, guard: Address) {
  return {
    domain: membersDomain(chainId, guard),
    types: {
      ShopMark: [
        { name: "sarraf", type: "address" },
        { name: "member", type: "address" },
        { name: "shop", type: "bool" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "ShopMark" as const,
    message: m,
  };
}

/**
 * RampSession: one signature per session for the ramp's PRIVATE READS
 * (orders, RFQs, receipts). The indexer hands out a single-use `nonce`
 * (POST /session/challenge), so the signature is bound to that indexer and
 * cannot be replayed; it answers with an opaque bearer token (30 min,
 * in memory) bound to `party`. Mutations still need a RampAction each.
 */
export interface RampSession {
  party: Address;
  purpose: "ramp-read";
  nonce: string;
}

export const RAMP_SESSION_TTL_SECONDS = 1800;

export function buildRampSessionTypedData(s: RampSession, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain(RAMP_AUTH_DOMAIN_NAME, RAMP_AUTH_DOMAIN_VERSION, chainId, guard),
    types: {
      RampSession: [
        { name: "party", type: "address" },
        { name: "purpose", type: "string" },
        { name: "nonce", type: "string" },
      ],
    },
    primaryType: "RampSession" as const,
    message: s,
  };
}
