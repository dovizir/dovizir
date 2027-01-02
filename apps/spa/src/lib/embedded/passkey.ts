"use client";

import { createPublicClient, http, encodeAbiParameters, parseAbi, parseAbiParameters, type Hex, type Address } from "viem";
import {
  createWebAuthnCredential,
  toWebAuthnAccount,
  toCoinbaseSmartAccount,
} from "viem/account-abstraction";
import { getChain, getRpcUrl } from "@dovizir/sdk";
import { paddedCredentialsGet } from "./webauthn-der";

/**
 * Passkey-owned smart account — the production replacement for the raw key in
 * localStorage (see account.ts).
 *
 * What changes for the user: nothing visible. There is still no seed phrase and
 * no "connect wallet". What changes underneath is that the signing key is a
 * WebAuthn P-256 credential held by the device's secure element — it is
 * NON-EXTRACTABLE, so an XSS bug can no longer walk off with the key, and the
 * device's own biometric gate stands in front of every signature.
 *
 * The account is a Coinbase Smart Wallet, chosen because it verifies P-256
 * signatures on-chain natively; most 4337 accounts assume a secp256k1 owner and
 * would need a separate verifier contract.
 *
 * Recovery is deliberately NOT solved here. A passkey is bound to a device (or
 * to a platform's sync), so losing the device without a recovery path loses the
 * account. That is Phase 5 / G9, and it is a security-sensitive flow: whoever
 * can restore an account must not be able to spend from it.
 */

const CREDENTIAL_STORAGE = "dovizir.passkey.credential";

/** The stored public half of a credential. Never the private key — that never
 *  leaves the secure element, which is the entire point. */
export type StoredCredential = {
  id: string;
  publicKey: Hex;
};

function ls(): Storage | null {
  return typeof window !== "undefined" ? window.localStorage : null;
}

/** True when the browser can do WebAuthn at all. Callers must degrade rather
 *  than fail: an old device still deserves a working wallet. */
export function supportsPasskeys(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    !!navigator.credentials
  );
}

export function peekCredential(): StoredCredential | null {
  const raw = ls()?.getItem(CREDENTIAL_STORAGE);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredCredential;
  } catch {
    return null;
  }
}

/**
 * Create a passkey. Triggers the platform prompt (Face ID / fingerprint / PIN).
 * `name` is what the user sees in their password manager, so it should read as
 * an account, not as a technical identifier.
 */
export async function createCredential(name = "Dovizir"): Promise<StoredCredential> {
  if (!supportsPasskeys()) throw new Error("passkeys-unsupported");
  // Random user id: without one ox hashes the name, and an authenticator
  // overwrites the passkey it already holds for the same site and user id.
  const credential = await createWebAuthnCredential({ user: { id: crypto.getRandomValues(new Uint8Array(32)), name } });
  const stored: StoredCredential = {
    id: credential.id,
    publicKey: credential.publicKey,
  };
  ls()?.setItem(CREDENTIAL_STORAGE, JSON.stringify(stored));
  return stored;
}

/**
 * Build the smart account for a stored credential.
 *
 * The address is DERIVED from the credential's public key, not stored, so the
 * same passkey always yields the same account — which is what makes the passkey
 * the thing worth backing up rather than a key we hand the user.
 */
export async function getSmartAccount(credential: StoredCredential) {
  const owner = toWebAuthnAccount({
    credential: { id: credential.id, publicKey: credential.publicKey },
    // ox mis-parses 1 in 256 DER signatures (short r): see webauthn-der.ts.
    getFn: paddedCredentialsGet(),
  });
  const client = createPublicClient({
    chain: getChain(),
    transport: http(getRpcUrl()),
  });
  // A device added to an EXISTING account (second phone, or after recovery)
  // does not derive that account's address from its own key: it uses the
  // linked address and its owner index there.
  const linked = peekLinkedAccount();
  if (linked && linked.credentialId === credential.id) {
    const acct = await toCoinbaseSmartAccount({
      client, owners: [owner], version: "1.1", address: linked.address, ownerIndex: linked.ownerIndex,
    });
    // viem's WebAuthn stub signature hardcodes owner index 0 (word 1 of the
    // SignatureWrapper). After recovery slot 0 is empty, so gas estimation
    // would revert AA23: put the real index in the stub.
    const getStubSignature = async () => {
      const stub = await acct.getStubSignature();
      const idx = BigInt(linked.ownerIndex).toString(16).padStart(64, "0");
      return `${stub.slice(0, 66)}${idx}${stub.slice(130)}` as Hex;
    };
    return { ...acct, getStubSignature };
  }
  // The RecoveryModule is an owner FROM CREATION: it is how the sarraf can
  // later bind a new phone's key to this same account (it only ever adds and
  // removes owners). Without it, recovery's execute reverts Unauthorized().
  const module = process.env.NEXT_PUBLIC_RECOVERY_MODULE_ADDRESS;
  const owners = module && /^0x[0-9a-fA-F]{40}$/.test(module) ? [owner, module as Address] : [owner];
  return toCoinbaseSmartAccount({ client, owners, version: "1.1" });
}

const LINKED_STORAGE = "dovizir.passkey.linked-account";
const PENDING_STORAGE = "dovizir.v1c.pending-key"; // written by lib/v1c/device-key.ts

interface LinkedAccount { address: `0x${string}`; ownerIndex: number; credentialId: string }

export function peekLinkedAccount(): LinkedAccount | null {
  try { const raw = ls()?.getItem(LINKED_STORAGE); return raw ? (JSON.parse(raw) as LinkedAccount) : null; }
  catch { return null; }
}

/**
 * Bind THIS device's pending passkey (lib/v1c/device-key.ts) to an existing
 * account, once that account has added it as an owner (from the old phone,
 * or by a completed sarraf recovery). Verifies on-chain and records the key's
 * owner index; only then does the pending key become the active credential.
 * Throws "not-an-owner-yet" if the account hasn't added this key.
 */
export async function linkExistingAccount(account: `0x${string}`): Promise<void> {
  const raw = ls()?.getItem(PENDING_STORAGE);
  if (!raw) throw new Error("no-pending-key");
  const pending = JSON.parse(raw) as StoredCredential;
  const xy = (pending.publicKey as string).replace(/^0x/, "").slice(-128);
  const ownerBytes = encodeAbiParameters(parseAbiParameters("bytes32, bytes32"), [`0x${xy.slice(0, 64)}`, `0x${xy.slice(64)}`]);
  const client = createPublicClient({ chain: getChain(), transport: http(getRpcUrl()) });
  const abi = parseAbi(["function nextOwnerIndex() view returns (uint256)", "function ownerAtIndex(uint256) view returns (bytes)"]);
  const n = Number(await client.readContract({ address: account, abi, functionName: "nextOwnerIndex" }));
  for (let i = n - 1; i >= 0; i--) {
    const o = await client.readContract({ address: account, abi, functionName: "ownerAtIndex", args: [BigInt(i)] });
    if (o.toLowerCase() === ownerBytes.toLowerCase()) {
      const linked: LinkedAccount = { address: account, ownerIndex: i, credentialId: pending.id };
      ls()?.setItem(LINKED_STORAGE, JSON.stringify(linked));
      ls()?.setItem(CREDENTIAL_STORAGE, JSON.stringify(pending));
      ls()?.removeItem(PENDING_STORAGE);
      return;
    }
  }
  throw new Error("not-an-owner-yet");
}

export function clearCredential(): void {
  ls()?.removeItem(CREDENTIAL_STORAGE);
}
