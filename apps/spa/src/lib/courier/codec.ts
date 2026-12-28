/**
 * Courier note wire format (v1.1). A note is everything a payee needs to
 * verify a payment OFFLINE and to relay it later: the chain + relay it is
 * bound to, the signed CourierTransfer, and the payer's signature.
 *
 * Binary, then base64url, carried in a link fragment
 *   https://<origin>/courier/n#<base64url>
 * The fragment never reaches a server (no request carries it), so a shared
 * link does not leak the note to our hosting or the indexer.
 *
 * Passkey signatures (Coinbase Smart Wallet, WebAuthn P-256) are stored as
 * their parts, not as the ~1.2 KB ABI blob: the challenge inside
 * clientDataJSON is ELIDED (it is the account's replay-safe hash of the note,
 * recomputed on decode), and the account's creation owners double as the
 * signer's public key. A typical note is ~420 bytes → a QR that phones scan
 * from a screen.
 *
 * Layout v1:
 *   magic 0xD0 0xC1 | varint chainId | relay(20) from(20) to(20)
 *   | uint id | uint amount | uint validAfter | uint validBefore | nonce(32)
 *   | kind(1): 0 = raw | 1 = passkey
 *   raw:     bytes signature
 *   passkey: varint ownerIndex | r(32) s(32) | flags(1) [bit0 init, bit1 key=owners[ownerIndex]]
 *            | [pubkey(64)] | bytes authenticatorData | varint challengeIndex
 *            | varint typeIndex | bytes clientDataJSON-without-challenge
 *            | [varint nOwners | bytes owner… | uint accountNonce]
 * where `uint` = len(1) + minimal big-endian bytes, `bytes` = varint len + data.
 */
import {
  bytesToHex,
  hexToBytes,
  hashTypedData,
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  parseAbi,
  type Hex,
} from "viem";
import { courierTypedData, type CourierAuthorization } from "@dovizir/sdk";

export type RawSig = { kind: "raw"; signature: Hex };

export type PasskeySig = {
  kind: "passkey";
  ownerIndex: number;
  r: bigint;
  s: bigint;
  /** x‖y, 64 bytes. */
  publicKey: Hex;
  authenticatorData: Hex;
  clientDataJSON: string;
  challengeIndex: number;
  typeIndex: number;
  /** ERC-6492: the account's creation owners + nonce (absent for linked devices). */
  init?: { owners: Hex[]; accountNonce: bigint };
};

export type CourierNote = {
  chainId: number;
  relay: Hex;
  auth: CourierAuthorization;
  sig: RawSig | PasskeySig;
};

export const ERC6492_MAGIC: Hex = "0x6492649264926492649264926492649264926492649264926492649264926492";
const MAGIC = [0xd0, 0xc1];
const CHALLENGE_KEY = '"challenge":"';

// ----------------------------------------------------------------- hashing

export function noteDigest(n: Pick<CourierNote, "chainId" | "relay" | "auth">): Hex {
  return hashTypedData(courierTypedData(n.relay, n.chainId, n.auth));
}

/** Coinbase Smart Wallet's replay-safe wrapper of `hash` for `account`. */
export function replaySafeHash(account: Hex, chainId: number, hash: Hex): Hex {
  return hashTypedData({
    domain: { name: "Coinbase Smart Wallet", version: "1", chainId, verifyingContract: account },
    types: { CoinbaseSmartWalletMessage: [{ name: "hash", type: "bytes32" }] },
    primaryType: "CoinbaseSmartWalletMessage",
    message: { hash },
  });
}

/** What the passkey signs: the account-bound wrapper of the note digest. */
export function noteChallenge(n: Pick<CourierNote, "chainId" | "relay" | "auth">): Hex {
  return replaySafeHash(n.auth.from, n.chainId, noteDigest(n));
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("courier: bad base64url");
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

// ------------------------------------------------------------ byte writer

class W {
  private parts: number[] = [];
  u8(x: number) {
    this.parts.push(x & 0xff);
  }
  varint(x: number | bigint) {
    let v = BigInt(x);
    if (v < 0n) throw new Error("courier: negative varint");
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) b |= 0x80;
      this.u8(b);
    } while (v > 0n);
  }
  fixed(h: Hex, n: number) {
    const b = hexToBytes(h);
    if (b.length !== n) throw new Error(`courier: expected ${n} bytes`);
    for (const x of b) this.u8(x);
  }
  uint(x: bigint) {
    if (x < 0n) throw new Error("courier: negative uint");
    const out: number[] = [];
    for (let v = x; v > 0n; v >>= 8n) out.unshift(Number(v & 0xffn));
    if (out.length > 32) throw new Error("courier: uint too big");
    this.u8(out.length);
    for (const b of out) this.u8(b);
  }
  bytes(b: Uint8Array) {
    this.varint(b.length);
    for (const x of b) this.u8(x);
  }
  done() {
    return Uint8Array.from(this.parts);
  }
}

class R {
  private i = 0;
  constructor(private b: Uint8Array) {}
  u8() {
    if (this.i >= this.b.length) throw new Error("courier: truncated");
    return this.b[this.i++];
  }
  varint(): bigint {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (shift > 63n) throw new Error("courier: varint too long");
      const x = this.u8();
      v |= BigInt(x & 0x7f) << shift;
      if (!(x & 0x80)) return v;
    }
  }
  small(): number {
    const v = this.varint();
    if (v > 1_000_000_000_000n) throw new Error("courier: out of range");
    return Number(v);
  }
  take(n: number): Uint8Array {
    if (this.i + n > this.b.length) throw new Error("courier: truncated");
    const out = this.b.slice(this.i, this.i + n);
    this.i += n;
    return out;
  }
  fixed(n: number): Hex {
    return bytesToHex(this.take(n));
  }
  uint(): bigint {
    const n = this.u8();
    if (n > 32) throw new Error("courier: uint too big");
    const bs = this.take(n);
    if (n > 0 && bs[0] === 0) throw new Error("courier: non-minimal uint");
    let v = 0n;
    for (const x of bs) v = (v << 8n) | BigInt(x);
    return v;
  }
  bytes(max = 4096): Uint8Array {
    const n = this.small();
    if (n > max) throw new Error("courier: field too long");
    return this.take(n);
  }
  end() {
    if (this.i !== this.b.length) throw new Error("courier: trailing bytes");
  }
}

const xy = (pk: Hex): Hex => {
  const h = pk.replace(/^0x/, "");
  if (h.length !== 128 && !(h.length === 130 && h.startsWith("04"))) throw new Error("courier: bad public key");
  return `0x${h.slice(-128)}` as Hex;
};

// ------------------------------------------------------------ encode / decode

export function encodeNote(note: CourierNote): Uint8Array {
  const w = new W();
  MAGIC.forEach((m) => w.u8(m));
  w.varint(note.chainId);
  w.fixed(note.relay, 20);
  w.fixed(note.auth.from, 20);
  w.fixed(note.auth.to, 20);
  w.uint(note.auth.id);
  w.uint(note.auth.amount);
  w.uint(note.auth.validAfter);
  w.uint(note.auth.validBefore);
  w.fixed(note.auth.nonce, 32);
  if (note.sig.kind === "raw") {
    w.u8(0);
    w.bytes(hexToBytes(note.sig.signature));
    return w.done();
  }
  const s = note.sig;
  w.u8(1);
  w.varint(s.ownerIndex);
  w.fixed(`0x${s.r.toString(16).padStart(64, "0")}`, 32);
  w.fixed(`0x${s.s.toString(16).padStart(64, "0")}`, 32);
  const pub = xy(s.publicKey);
  const keyFromOwners = !!s.init && s.init.owners[s.ownerIndex]?.toLowerCase() === pub.toLowerCase();
  w.u8((s.init ? 1 : 0) | (keyFromOwners ? 2 : 0));
  if (!keyFromOwners) w.fixed(pub, 64);
  w.bytes(hexToBytes(s.authenticatorData));
  w.varint(s.challengeIndex);
  w.varint(s.typeIndex);
  // Elide the challenge (43 chars of base64url) — it is recomputed on decode.
  const expected = base64url(hexToBytes(noteChallenge(note)));
  const at = s.challengeIndex + CHALLENGE_KEY.length;
  if (
    s.clientDataJSON.slice(s.challengeIndex, at) !== CHALLENGE_KEY ||
    s.clientDataJSON.slice(at, at + expected.length) !== expected
  ) {
    throw new Error("courier: clientDataJSON does not carry this note's challenge");
  }
  const stripped = s.clientDataJSON.slice(0, at) + s.clientDataJSON.slice(at + expected.length);
  w.bytes(new TextEncoder().encode(stripped));
  if (s.init) {
    w.varint(s.init.owners.length);
    for (const o of s.init.owners) w.bytes(hexToBytes(o));
    w.uint(s.init.accountNonce);
  }
  return w.done();
}

export function decodeNote(bytes: Uint8Array): CourierNote {
  const r = new R(bytes);
  if (r.u8() !== MAGIC[0] || r.u8() !== MAGIC[1]) throw new Error("courier: not a courier note");
  const chainId = r.small();
  const relay = getAddress(r.fixed(20));
  const auth: CourierAuthorization = {
    from: getAddress(r.fixed(20)),
    to: getAddress(r.fixed(20)),
    id: r.uint(),
    amount: r.uint(),
    validAfter: r.uint(),
    validBefore: r.uint(),
    nonce: r.fixed(32),
  };
  const kind = r.u8();
  if (kind === 0) {
    const sig: RawSig = { kind: "raw", signature: bytesToHex(r.bytes()) };
    r.end();
    return { chainId, relay, auth, sig };
  }
  if (kind !== 1) throw new Error("courier: unknown signature kind");
  const ownerIndex = r.small();
  const sr = BigInt(r.fixed(32));
  const ss = BigInt(r.fixed(32));
  const flags = r.u8();
  if (flags & ~3) throw new Error("courier: unknown flags");
  let publicKey: Hex | undefined = flags & 2 ? undefined : r.fixed(64);
  const authenticatorData = bytesToHex(r.bytes(1024));
  const challengeIndex = r.small();
  const typeIndex = r.small();
  const stripped = new TextDecoder("utf-8", { fatal: true }).decode(r.bytes(2048));
  let init: PasskeySig["init"];
  if (flags & 1) {
    const n = r.small();
    if (n === 0 || n > 16) throw new Error("courier: bad owners");
    const owners: Hex[] = [];
    for (let i = 0; i < n; i++) owners.push(bytesToHex(r.bytes(64)));
    init = { owners, accountNonce: r.uint() };
  }
  r.end();
  if (flags & 2) {
    const o = init?.owners[ownerIndex];
    if (!o || hexToBytes(o).length !== 64) throw new Error("courier: owner index has no passkey");
    publicKey = o;
  }
  const at = challengeIndex + CHALLENGE_KEY.length;
  if (stripped.slice(challengeIndex, at) !== CHALLENGE_KEY) throw new Error("courier: bad clientDataJSON");
  const challenge = base64url(hexToBytes(noteChallenge({ chainId, relay, auth })));
  const clientDataJSON = stripped.slice(0, at) + challenge + stripped.slice(at);
  return {
    chainId,
    relay,
    auth,
    sig: {
      kind: "passkey",
      ownerIndex,
      r: sr,
      s: ss,
      publicKey: publicKey!,
      authenticatorData,
      clientDataJSON,
      challengeIndex,
      typeIndex,
      init,
    },
  };
}

// ------------------------------------------------------------- text / links

export const NOTE_PATH = "/courier/n";

export function noteToText(note: CourierNote): string {
  return base64url(encodeNote(note));
}

export function noteToLink(note: CourierNote, origin: string): string {
  return `${origin}${NOTE_PATH}#${noteToText(note)}`;
}

/** Accepts a full link, a "#…" fragment, or the bare base64url payload. */
export function parseNoteInput(raw: string): CourierNote {
  let s = raw.trim();
  const hash = s.indexOf("#");
  if (hash >= 0) s = s.slice(hash + 1);
  return decodeNote(fromBase64url(s));
}

// --------------------------------------------------------- on-chain form

const createAccountAbi = parseAbi(["function createAccount(bytes[] owners, uint256 nonce) payable returns (address)"]);

/** The `signature` argument of CourierRelay.relay for this note. */
export function onchainSignature(note: CourierNote, factory: Hex): Hex {
  if (note.sig.kind === "raw") return note.sig.signature;
  const s = note.sig;
  const webauthn = encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "authenticatorData", type: "bytes" },
          { name: "clientDataJSON", type: "string" },
          { name: "challengeIndex", type: "uint256" },
          { name: "typeIndex", type: "uint256" },
          { name: "r", type: "uint256" },
          { name: "s", type: "uint256" },
        ],
      },
    ],
    [
      {
        authenticatorData: s.authenticatorData,
        clientDataJSON: s.clientDataJSON,
        challengeIndex: BigInt(s.challengeIndex),
        typeIndex: BigInt(s.typeIndex),
        r: s.r,
        s: s.s,
      },
    ],
  );
  const wrapped = encodeAbiParameters(
    [{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }],
    [{ ownerIndex: BigInt(s.ownerIndex), signatureData: webauthn }],
  );
  if (!s.init) return wrapped;
  const create = encodeFunctionData({ abi: createAccountAbi, functionName: "createAccount", args: [s.init.owners, s.init.accountNonce] });
  return concat([encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "bytes" }], [factory, create, wrapped]), ERC6492_MAGIC]);
}

/** Stable store key for a note: one note per (payer, nonce). */
export function noteKey(note: Pick<CourierNote, "auth">): string {
  return `${note.auth.from.toLowerCase()}:${note.auth.nonce.toLowerCase()}`;
}
