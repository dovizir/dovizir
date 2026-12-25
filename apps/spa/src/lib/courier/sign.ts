/**
 * Payer side: sign a courier note OFFLINE. No RPC is touched: the account
 * address, owner index and creation owners come from the offline profile
 * (lib/courier/offline.ts), the passkey signs locally (WebAuthn), and the
 * replay-safe hash is computed here.
 */
import { bytesToHex, hexToBytes, type Hex, type LocalAccount } from "viem";
import { toWebAuthnAccount } from "viem/account-abstraction";
import { COURIER_DEFAULT_VALIDITY, type CourierAuthorization } from "@dovizir/sdk";
import { noteChallenge, noteDigest, type CourierNote } from "./codec";

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export function randomNonce(): Hex {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;
}

export function buildAuthorization(p: {
  from: Hex;
  to: Hex;
  id: bigint;
  amount: bigint;
  now?: number;
  validity?: bigint;
  nonce?: Hex;
}): CourierAuthorization {
  const now = BigInt(Math.floor(p.now ?? Date.now() / 1000));
  return {
    from: p.from,
    to: p.to,
    id: p.id,
    amount: p.amount,
    // relay() needs block.timestamp > validAfter: backdate for clock skew.
    validAfter: now - 300n,
    validBefore: now + (p.validity ?? COURIER_DEFAULT_VALIDITY),
    nonce: p.nonce ?? randomNonce(),
  };
}

/** The WebAuthn half viem returns from a passkey sign. */
type WebAuthnSigner = {
  sign: (p: { hash: Hex }) => Promise<{
    signature: Hex;
    webauthn: { authenticatorData: Hex; clientDataJSON: string; challengeIndex: number; typeIndex: number };
  }>;
};

/** Sign with a passkey owner of a Coinbase Smart Wallet. */
export async function signPasskeyNote(p: {
  chainId: number;
  relay: Hex;
  auth: CourierAuthorization;
  signer: WebAuthnSigner;
  publicKey: Hex;
  ownerIndex: number;
  /** Creation owners (ERC-6492), when this key is the account's original one. */
  initOwners?: Hex[];
}): Promise<CourierNote> {
  const base = { chainId: p.chainId, relay: p.relay, auth: p.auth };
  const { signature, webauthn } = await p.signer.sign({ hash: noteChallenge(base) });
  const b = hexToBytes(signature);
  const r = BigInt(bytesToHex(b.slice(0, 32)));
  let s = BigInt(bytesToHex(b.slice(32, 64)));
  if (s > P256_N / 2n) s = P256_N - s; // the account accepts low-s only; (r, n-s) is equally valid
  return {
    ...base,
    sig: {
      kind: "passkey",
      ownerIndex: p.ownerIndex,
      r,
      s,
      publicKey: `0x${p.publicKey.replace(/^0x/, "").slice(-128)}` as Hex,
      authenticatorData: webauthn.authenticatorData,
      clientDataJSON: webauthn.clientDataJSON,
      challengeIndex: webauthn.challengeIndex,
      typeIndex: webauthn.typeIndex,
      init: p.initOwners ? { owners: p.initOwners, accountNonce: 0n } : undefined,
    },
  };
}

export function passkeySigner(credential: { id: string; publicKey: Hex }): WebAuthnSigner {
  return toWebAuthnAccount({ credential }) as unknown as WebAuthnSigner;
}

/** Dev-chain legacy wallet (raw key): a plain EIP-712 signature. */
export async function signEoaNote(p: { chainId: number; relay: Hex; auth: CourierAuthorization; account: LocalAccount }) {
  const base = { chainId: p.chainId, relay: p.relay, auth: p.auth };
  const signature = await p.account.sign!({ hash: noteDigest(base) });
  return { ...base, sig: { kind: "raw" as const, signature } } satisfies CourierNote;
}
