/**
 * Work around a DER-parsing bug in ox (viem's WebAuthn signer, ox 0.8.7):
 * `parseAsn1Signature` locates r and s by FIXED offsets, assuming r is encoded
 * in 32 or 33 bytes. DER drops leading zero bytes, so whenever r < 2^248
 * (1 signature in 256) r is 31 bytes long, ox reads the wrong bytes and the
 * passkey signature is garbage: the UserOperation fails AA24 / the read
 * session answers 401 and the member sees "That did not work". Measured:
 * 80 of 20,000 signatures (0.40%), found by the mainnet-fork e2e (a member's
 * second recovery veto failed at random).
 *
 * The fix is applied where the assertion enters ox: `toWebAuthnAccount`'s
 * `getFn`. The authenticator's DER signature is parsed by its real lengths and
 * re-encoded with both INTEGERs as 33 bytes (0x00 + 32-byte big-endian value),
 * which ox's offsets read correctly for every r and s. Nothing else consumes
 * the re-encoded bytes; the verified signature (r, s) is unchanged.
 */

/** Parse a DER ECDSA signature by its lengths; re-encode r and s as 0x00‖32 bytes. */
export function padP256DerSignature(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30 || der[1] & 0x80) throw new Error("not a short-form DER signature");
  let i = 2;
  const int = (): Uint8Array => {
    if (der[i] !== 0x02) throw new Error("DER: expected INTEGER");
    const len = der[i + 1];
    const v = der.subarray(i + 2, i + 2 + len);
    if (v.length !== len) throw new Error("DER: truncated INTEGER");
    i += 2 + len;
    let k = 0;
    while (k < v.length - 1 && v[k] === 0) k++;
    const body = v.subarray(k);
    if (body.length > 32) throw new Error("DER: INTEGER wider than 32 bytes");
    const out = new Uint8Array(33); // out[0] = 0x00, the value right-aligned in out[1..33)
    out.set(body, 33 - body.length);
    return out;
  };
  const r = int();
  const s = int();
  return Uint8Array.of(0x30, 2 * (2 + 33), 0x02, 33, ...r, 0x02, 33, ...s);
}

// ox types the options with its own CredentialRequestOptions; ours only passes them through.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Get = (options?: any) => Promise<Credential | null>;

/**
 * A `getFn` for viem's `toWebAuthnAccount` (ox WebAuthnP256.sign): the
 * platform assertion, with its signature re-encoded by padP256DerSignature.
 * `get` is injectable for tests; it defaults to navigator.credentials.get.
 */
export function paddedCredentialsGet(get?: Get) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (options?: any): Promise<Credential | null> => {
    const c = (await (get ?? ((o) => navigator.credentials.get(o)))(options)) as PublicKeyCredential | null;
    if (!c) return c;
    const r = c.response as AuthenticatorAssertionResponse;
    const sig = padP256DerSignature(new Uint8Array(r.signature));
    // The platform object's fields are read-only getters: hand ox a plain copy.
    return {
      id: c.id,
      rawId: c.rawId,
      type: c.type,
      authenticatorAttachment: c.authenticatorAttachment,
      getClientExtensionResults: () => c.getClientExtensionResults(),
      response: {
        authenticatorData: r.authenticatorData,
        clientDataJSON: r.clientDataJSON,
        signature: sig.buffer.slice(sig.byteOffset, sig.byteOffset + sig.byteLength),
        userHandle: r.userHandle,
      },
    } as unknown as Credential;
  };
}
