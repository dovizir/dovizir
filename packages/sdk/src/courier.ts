import type { Hex } from "./addresses";
import { ZERO_ADDRESS } from "./addresses";

/**
 * v1.1 courier mode: EIP-712 typed data for CourierRelay.relay (see
 * packages/contracts/src/CourierRelay.sol and docs/design/courier-mode.md).
 *
 * Domain: name "Dovizir Courier", version "1", chainId, verifyingContract =
 * the CourierRelay. Deliberately NOT IouToken's "Dovizir IOU" domain: a
 * courier note can never be replayed as an IouToken authorization or back.
 */

export const COURIER_TYPES = {
  CourierTransfer: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "id", type: "uint256" },
    { name: "amount", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface CourierAuthorization {
  from: Hex;
  to: Hex;
  id: bigint;
  amount: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

/** CourierRelay.MAX_VALIDITY. */
export const COURIER_MAX_VALIDITY = 30n * 24n * 3600n;
/** App default: a week, long enough to outlast a typical shutdown day. */
export const COURIER_DEFAULT_VALIDITY = 7n * 24n * 3600n;

/** Coinbase Smart Wallet v1.1 factory (same address on Celo + Celo Sepolia). */
export const CB_FACTORY_V11: Hex = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";
/** CoinbaseSmartWalletFactory.initCodeHash() for v1.1 (ERC-1967 proxy to
 *  implementation 0x00000110dCdEdC9581cb5eCB8467282f2926534d), read from Celo. */
export const CB_FACTORY_V11_INIT_CODE_HASH: Hex =
  "0xa53d9968113cdf38ec78edc985b30bcb1a274ddaa221624c1d15604f70b0761a";

export function courierDomain(relay: Hex, chainId: number) {
  return { name: "Dovizir Courier", version: "1", chainId, verifyingContract: relay } as const;
}

export function courierTypedData(relay: Hex, chainId: number, message: CourierAuthorization) {
  return {
    domain: courierDomain(relay, chainId),
    types: COURIER_TYPES,
    primaryType: "CourierTransfer",
    message,
  } as const;
}

/** CourierRelay.Preflight, in order. */
export const COURIER_PREFLIGHT = [
  "ok",
  "nonceUsed",
  "badParties",
  "zeroAmount",
  "badWindow",
  "notOptedIn",
  "insufficientBalance",
  "walletCap",
  "recoveryWords",
] as const;
export type CourierPreflight = (typeof COURIER_PREFLIGHT)[number];

/** CourierRelay.State, in order. */
export const COURIER_STATE = ["unused", "relayed", "canceled"] as const;
export type CourierState = (typeof COURIER_STATE)[number];

export function getCourierRelayAddress(): Hex {
  const v = process.env.NEXT_PUBLIC_COURIER_RELAY_ADDRESS;
  return v && /^0x[0-9a-fA-F]{40}$/.test(v) ? (v as Hex) : ZERO_ADDRESS;
}

export function getCbFactoryAddress(): Hex {
  const v = process.env.NEXT_PUBLIC_CB_FACTORY_ADDRESS;
  return v && /^0x[0-9a-fA-F]{40}$/.test(v) ? (v as Hex) : CB_FACTORY_V11;
}

/** The v1.1 feature flag: courier mode is OFF unless NEXT_PUBLIC_FEATURE_COURIER=1. */
export function isCourierEnabled(): boolean {
  return process.env.NEXT_PUBLIC_FEATURE_COURIER === "1";
}
