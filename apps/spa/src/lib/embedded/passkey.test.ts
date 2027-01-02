// A second passkey must never replace the first one: an authenticator keeps one
// discoverable credential per relying party and WebAuthn user id.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toWebAuthnAccount } from "viem/account-abstraction";
import { createPendingDeviceKey } from "../v1c/device-key";
import { createCredential, type StoredCredential } from "./passkey";
import { paddedCredentialsGet } from "./webauthn-der";

const b64url = (b: BufferSource) => Buffer.from(b as Uint8Array).toString("base64url");

/** One synced keychain: create() overwrites the entry with the same rp and user id, as CTAP2 says. */
function fakeAuthenticator() {
  const keys = new Map<string, { id: string; privateKey: CryptoKey }>();
  return {
    keys,
    async create({ publicKey: o }: { publicKey: PublicKeyCredentialCreationOptions }) {
      const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
      const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
      keys.set(`${o.rp.id}:${b64url(o.user.id)}`, { id, privateKey: kp.privateKey });
      return { id, type: "public-key", response: { getPublicKey: () => spki } };
    },
    async get({ publicKey: o }: { publicKey: PublicKeyCredentialRequestOptions }) {
      const key = [...keys.values()].find((k) => o.allowCredentials?.some((c) => b64url(c.id) === k.id));
      if (!key) throw new DOMException("no such passkey", "NotAllowedError");
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new Uint8Array(32)));
      const int = (b: Uint8Array) => [2, 33, 0, ...b];
      const signature = Uint8Array.of(0x30, 70, ...int(raw.subarray(0, 32)), ...int(raw.subarray(32))).buffer;
      const clientDataJSON = new TextEncoder().encode('{"type":"webauthn.get","challenge":"x"}').buffer;
      return { id: key.id, type: "public-key", response: { authenticatorData: new ArrayBuffer(37), clientDataJSON, signature, userHandle: null } };
    },
  };
}

let auth: ReturnType<typeof fakeAuthenticator>;
let store: Map<string, string>;

beforeEach(() => {
  auth = fakeAuthenticator();
  store = new Map();
  const navigator = { credentials: auth };
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("window", {
    navigator,
    PublicKeyCredential: class {},
    location: { hostname: "dovizir.test" },
    document: { title: "Dovizir" },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
  });
});

const sign = (credential: StoredCredential) =>
  toWebAuthnAccount({ credential, rpId: "dovizir.test", getFn: paddedCredentialsGet(auth.get as never) }).sign({ hash: `0x${"11".repeat(32)}` });

const pending = async (): Promise<StoredCredential> => {
  await createPendingDeviceKey();
  return JSON.parse(store.get("dovizir.v1c.pending-key")!);
};

describe("two passkeys in one keychain", () => {
  for (const [name, make] of [["createCredential", () => createCredential()], ["createPendingDeviceKey", pending]] as const)
    it(`${name}: the first key still signs after a second one is made`, async () => {
      const first = await make();
      await sign(first);
      store.clear(); // a second device on the same platform account
      const second = await make();
      await sign(second);
      await sign(first);
      expect(auth.keys.size).toBe(2);
    });
});
