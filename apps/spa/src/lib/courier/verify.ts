/**
 * OFFLINE verification of a courier note, on the payee's phone, with no RPC.
 *
 * What offline verification CAN prove:
 *  - the note is bound to OUR chain and OUR relay (else it can never settle);
 *  - the signature is valid for the stated payer:
 *      EOA: ecrecover == from;
 *      passkey: a valid WebAuthn P-256 assertion over the payer account's
 *      replay-safe hash of this exact note, by a key that — via the ERC-6492
 *      creation owners — derives the payer's account address (CREATE2). A
 *      key added later (second phone, recovery) cannot be tied to the account
 *      offline: "keyOnly", confirmed only at relay;
 *  - the validity window.
 *
 * What it can NEVER prove: that the money is there. The payer may have spent
 * it, signed it twice, or cancelled — a note is a PROMISE until relayed.
 */
import {
  encodeAbiParameters,
  getContractAddress,
  hexToBytes,
  keccak256,
  recoverAddress,
  type Hex,
} from "viem";
import { COURIER_MAX_VALIDITY } from "@dovizir/sdk";
import { noteChallenge, noteDigest, base64url, type CourierNote, type PasskeySig } from "./codec";

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export type VerifyContext = {
  chainId: number;
  relay: Hex;
  factory: Hex;
  factoryInitCodeHash: Hex;
  /** Seconds since epoch (injected for tests). */
  now: number;
};

export type Verification = {
  /** Signature cryptographically valid for some key of the payer. */
  signature: "valid" | "invalid";
  /** account = key proven to belong to `from`; keyOnly = valid key, link unproven offline. */
  binding: "account" | "keyOnly" | "eoa" | "none";
  domain: "ok" | "wrongChain" | "wrongRelay";
  time: "ok" | "notYetValid" | "expired" | "badWindow";
  /** Seconds until expiry (negative once expired). */
  expiresIn: number;
  /** Everything checkable offline checks out (it is still only a promise). */
  ok: boolean;
};

/** Coinbase Smart Wallet factory getAddress(owners, nonce), offline. */
export function predictCbAccount(factory: Hex, initCodeHash: Hex, owners: Hex[], nonce: bigint): Hex {
  const salt = keccak256(encodeAbiParameters([{ type: "bytes[]" }, { type: "uint256" }], [owners, nonce]));
  return getContractAddress({ opcode: "CREATE2", from: factory, salt, bytecodeHash: initCodeHash });
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data as BufferSource));
}

/** Mirrors webauthn-sol's WebAuthn.verify (requireUV = false), as the account runs it. */
export async function verifyWebAuthn(sig: PasskeySig, challenge: Hex): Promise<boolean> {
  const cdj = sig.clientDataJSON;
  if (cdj.slice(sig.typeIndex, sig.typeIndex + 21) !== '"type":"webauthn.get"') return false;
  const expected = `"challenge":"${base64url(hexToBytes(challenge))}"`;
  if (cdj.slice(sig.challengeIndex, sig.challengeIndex + expected.length) !== expected) return false;
  const auth = hexToBytes(sig.authenticatorData);
  if (auth.length < 37) return false;
  const flags = auth[32];
  if ((flags & 0x01) === 0) return false; // user present
  if ((flags & 0x08) === 0 && (flags & 0x10) !== 0) return false; // BS without BE
  if (sig.s > P256_N / 2n || sig.s === 0n || sig.r === 0n || sig.r >= P256_N) return false; // account rejects high-s

  const cdjHash = await sha256(new TextEncoder().encode(cdj));
  const message = new Uint8Array(auth.length + 32);
  message.set(auth, 0);
  message.set(cdjHash, auth.length);
  const raw = new Uint8Array(65);
  raw[0] = 0x04;
  raw.set(hexToBytes(sig.publicKey), 1);
  const rs = new Uint8Array(64);
  rs.set(hexToBytes(`0x${sig.r.toString(16).padStart(64, "0")}`), 0);
  rs.set(hexToBytes(`0x${sig.s.toString(16).padStart(64, "0")}`), 32);
  try {
    const key = await globalThis.crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    return await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rs, message);
  } catch {
    return false; // not a point on the curve, etc.
  }
}

export async function verifyNote(note: CourierNote, ctx: VerifyContext): Promise<Verification> {
  const domain: Verification["domain"] =
    note.chainId !== ctx.chainId ? "wrongChain" : note.relay.toLowerCase() !== ctx.relay.toLowerCase() ? "wrongRelay" : "ok";

  const { validAfter, validBefore } = note.auth;
  const now = BigInt(Math.floor(ctx.now));
  const time: Verification["time"] =
    validBefore <= validAfter || validBefore - validAfter > COURIER_MAX_VALIDITY
      ? "badWindow"
      : now <= validAfter
        ? "notYetValid"
        : now >= validBefore
          ? "expired"
          : "ok";

  let signature: Verification["signature"] = "invalid";
  let binding: Verification["binding"] = "none";
  if (note.sig.kind === "raw") {
    if (note.sig.signature.length === 132) {
      try {
        const got = await recoverAddress({ hash: noteDigest(note), signature: note.sig.signature });
        if (got.toLowerCase() === note.auth.from.toLowerCase()) {
          signature = "valid";
          binding = "eoa";
        }
      } catch {
        /* malformed */
      }
    }
  } else if (await verifyWebAuthn(note.sig, noteChallenge(note))) {
    signature = "valid";
    binding = "keyOnly";
    const init = note.sig.init;
    if (
      init &&
      init.owners[note.sig.ownerIndex]?.toLowerCase() === note.sig.publicKey.toLowerCase() &&
      predictCbAccount(ctx.factory, ctx.factoryInitCodeHash, init.owners, init.accountNonce).toLowerCase() ===
        note.auth.from.toLowerCase()
    ) {
      binding = "account";
    }
  }

  const sane =
    note.auth.amount > 0n &&
    note.auth.to.toLowerCase() !== note.auth.from.toLowerCase() &&
    !/^0x0{40}$/i.test(note.auth.to);
  return {
    signature,
    binding,
    domain,
    time,
    expiresIn: Number(validBefore - now),
    ok: sane && signature === "valid" && domain === "ok" && (time === "ok" || time === "notYetValid"),
  };
}
