/**
 * Test-only software passkey: a WebCrypto P-256 key that produces WebAuthn
 * assertions shaped exactly like a phone's (authenticatorData + clientDataJSON
 * with the base64url challenge). Used by the vitest suites and the fixture
 * generator for the Celo fork test — never by the app.
 */
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { base64url } from "./codec";

export async function softPasskey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return wrap(pair);
}

export const softPasskeyFrom = (pair: CryptoKeyPair) => wrap(pair);

async function wrap(pair: CryptoKeyPair) {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const publicKey = bytesToHex(raw.slice(1)) as Hex; // x‖y
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dovizir.com")));
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = 0x05; // UP | UV
  return {
    publicKey,
    async sign({ hash }: { hash: Hex }) {
      const clientDataJSON = `{"type":"webauthn.get","challenge":"${base64url(hexToBytes(hash))}","origin":"https://dovizir.com","crossOrigin":false}`;
      const cdjHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clientDataJSON)));
      const msg = new Uint8Array(69);
      msg.set(authData, 0);
      msg.set(cdjHash, 37);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, msg));
      return {
        signature: bytesToHex(sig) as Hex,
        webauthn: { authenticatorData: bytesToHex(authData) as Hex, clientDataJSON, challengeIndex: 23, typeIndex: 1 },
      };
    },
  };
}
