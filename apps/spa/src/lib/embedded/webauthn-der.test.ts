import { describe, expect, it } from "vitest";
import { toWebAuthnAccount } from "viem/account-abstraction";
import { padP256DerSignature, paddedCredentialsGet } from "./webauthn-der";

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const big = (b: Uint8Array) => BigInt("0x" + Buffer.from(b).toString("hex"));
const hex32 = (v: bigint) => v.toString(16).padStart(64, "0");

/** Minimal DER, exactly as an authenticator emits it (leading zeros dropped). */
function derInt(b: Uint8Array): number[] {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  let v = Array.from(b.subarray(i));
  if (v[0] & 0x80) v = [0, ...v];
  return [2, v.length, ...v];
}
const toDer = (raw: Uint8Array) => {
  const r = derInt(raw.subarray(0, 32));
  const s = derInt(raw.subarray(32));
  return Uint8Array.of(0x30, r.length + s.length, ...r, ...s);
};

/** A fake navigator.credentials.get returning a fixed assertion signature. */
function fakeGet(der: Uint8Array) {
  const clientDataJSON = new TextEncoder().encode('{"type":"webauthn.get","challenge":"x","origin":"https://t"}');
  return async () =>
    ({
      id: "AAAA",
      rawId: new ArrayBuffer(3),
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: { authenticatorData: new Uint8Array(37).buffer, clientDataJSON: clientDataJSON.buffer, signature: der.slice().buffer, userHandle: null },
    }) as unknown as Credential;
}

async function viemSignature(der: Uint8Array, getFn?: ReturnType<typeof paddedCredentialsGet>) {
  const owner = toWebAuthnAccount({ rpId: "t", credential: { id: "AAAA", publicKey: `0x04${"11".repeat(64)}` }, getFn: getFn ?? (fakeGet(der) as never) });
  return (await owner.sign({ hash: `0x${"22".repeat(32)}` })).signature.slice(2, 130);
}

describe("P-256 DER signatures through viem's WebAuthn signer", async () => {
  // Real signatures; keep the ones whose r is < 2^248 (DER: 31-byte r).
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const short: Uint8Array[] = [];
  const normal: Uint8Array[] = [];
  for (let i = 0; short.length < 4 || normal.length < 4; i++) {
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, Uint8Array.of(i & 255, i >> 8, i >> 16)));
    (raw[0] === 0 ? short : normal).push(raw);
  }
  const want = (raw: Uint8Array) => {
    let s = big(raw.subarray(32));
    if (s > N / 2n) s = N - s; // low-s, as Coinbase Smart Wallet requires
    return hex32(big(raw.subarray(0, 32))) + hex32(s);
  };

  it("regression: unpadded, ox reads a short-r signature wrong (the bug this works around)", async () => {
    for (const raw of short) expect(await viemSignature(toDer(raw))).not.toBe(want(raw));
  });

  it("padded: every signature, short r or not, comes out as the exact (r, low-s)", async () => {
    for (const raw of [...short, ...normal]) {
      expect(await viemSignature(toDer(raw), paddedCredentialsGet(fakeGet(toDer(raw))))).toBe(want(raw));
    }
  });

  it("re-encodes r and s as 33-byte INTEGERs; rejects what is not a DER signature", () => {
    const out = padP256DerSignature(toDer(short[0]));
    expect(out.length).toBe(72);
    expect([out[0], out[1], out[2], out[3], out[4], out[38], out[39]]).toEqual([0x30, 70, 2, 33, 0, 33, 0]);
    expect(() => padP256DerSignature(Uint8Array.of(1, 2, 3))).toThrow();
  });
});
