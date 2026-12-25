import { describe, expect, it } from "vitest";
import { decodeAbiParameters, encodeAbiParameters, sliceHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CB_FACTORY_V11, CB_FACTORY_V11_INIT_CODE_HASH } from "@dovizir/sdk";
import {
  decodeNote,
  encodeNote,
  ERC6492_MAGIC,
  noteToLink,
  onchainSignature,
  parseNoteInput,
  type CourierNote,
} from "./codec";
import { confirmPayerKeyOnline, predictCbAccount, verifyNote, type VerifyContext } from "./verify";
import { reservedByTranche } from "./reserve";
import { availableByTranche } from "./offline";
import type { OutboxItem } from "./store";
import { buildAuthorization, signEoaNote, signPasskeyNote } from "./sign";
import { softPasskey } from "./test-passkey";

const RELAY = "0xB45b3c335785D1613D9587fA23eD1e1Ea44b101e" as Hex;
const MODULE = "0x6985c91901d47804564bb155267991bf3fd9f476" as Hex;
const PAYEE = "0xB0cf8e97E620A707c4F6F45570eC18310864FdbD" as Hex;
const TRANCHE = BigInt("0x7d36d1b9b5e3bc2f6b7a7c4bd0c2f2e1d3a4b5c6");
const NOW = 1_800_000_000;
const ctx: VerifyContext = {
  chainId: 42220,
  relay: RELAY,
  factory: CB_FACTORY_V11,
  factoryInitCodeHash: CB_FACTORY_V11_INIT_CODE_HASH,
  now: NOW + 60,
};

const ownerOf = (xy: Hex) => xy;
const moduleOwner = encodeAbiParameters([{ type: "address" }], [MODULE]);

async function passkeyNote(opts: { amount?: bigint; withInit?: boolean } = {}) {
  const pk = await softPasskey();
  const owners = [ownerOf(pk.publicKey), moduleOwner];
  const from = predictCbAccount(CB_FACTORY_V11, CB_FACTORY_V11_INIT_CODE_HASH, owners, 0n);
  const auth = buildAuthorization({ from, to: PAYEE, id: TRANCHE, amount: opts.amount ?? 120_000_000n, now: NOW });
  const note = await signPasskeyNote({
    chainId: 42220,
    relay: RELAY,
    auth,
    signer: pk,
    publicKey: pk.publicKey,
    ownerIndex: 0,
    initOwners: opts.withInit === false ? undefined : owners,
  });
  return { note, pk, owners };
}

describe("Coinbase account prediction (offline CREATE2)", () => {
  it("matches the real factory's getAddress on Celo", () => {
    // owners/address captured from forno.celo.org: getAddress([passkey, module], 0)
    const owners: Hex[] = [
      "0x72dc9da42ab19706650b3eeeaa451cdf7c49b7a9c476285ed308b1fe279567270ae0f5034c06623a9cb33a4f870aeaf75fa776fa2f0897ae1ff0b08cff735309",
      "0x0000000000000000000000006985c91901d47804564bb155267991bf3fd9f476",
    ];
    expect(predictCbAccount(CB_FACTORY_V11, CB_FACTORY_V11_INIT_CODE_HASH, owners, 0n)).toBe(
      "0xFB23799ab74Bc42e332960b7b416B23FC3Fc1071",
    );
  });
});

describe("codec", () => {
  it("round-trips a passkey note and stays QR-sized", async () => {
    const { note } = await passkeyNote();
    const bytes = encodeNote(note);
    expect(bytes.length).toBeLessThan(520);
    expect(decodeNote(bytes)).toEqual(note);
  });

  it("round-trips an EOA note", async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const note = await signEoaNote({
      chainId: 42220,
      relay: RELAY,
      auth: buildAuthorization({ from: acct.address, to: PAYEE, id: TRANCHE, amount: 5n, now: NOW }),
      account: acct,
    });
    expect(decodeNote(encodeNote(note))).toEqual(note);
  });

  it("parses a link, a fragment, or the bare payload", async () => {
    const { note } = await passkeyNote();
    const link = noteToLink(note, "https://dovizir.com");
    expect(link.startsWith("https://dovizir.com/courier/n#")).toBe(true);
    expect(parseNoteInput(link)).toEqual(note);
    expect(parseNoteInput(link.slice(link.indexOf("#")))).toEqual(note);
    expect(parseNoteInput(link.slice(link.indexOf("#") + 1))).toEqual(note);
  });

  it("rejects garbage, truncation and trailing bytes", async () => {
    const { note } = await passkeyNote();
    const bytes = encodeNote(note);
    expect(() => decodeNote(bytes.slice(0, bytes.length - 1))).toThrow();
    expect(() => decodeNote(Uint8Array.from([...bytes, 0]))).toThrow();
    expect(() => decodeNote(Uint8Array.from([1, 2, 3]))).toThrow(/not a courier note/);
    expect(() => parseNoteInput("not base64!")).toThrow();
  });

  it("refuses to encode a signature over a different note", async () => {
    const { note } = await passkeyNote();
    const forged: CourierNote = { ...note, auth: { ...note.auth, amount: note.auth.amount + 1n } };
    expect(() => encodeNote(forged)).toThrow(/challenge/);
  });

  it("builds the ERC-6492 on-chain signature around the Coinbase wrapper", async () => {
    const { note, owners } = await passkeyNote();
    const sig = onchainSignature(note, CB_FACTORY_V11);
    expect(sliceHex(sig, -32)).toBe(ERC6492_MAGIC);
    const [factory, create, inner] = decodeAbiParameters(
      [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
      sliceHex(sig, 0, (sig.length - 2) / 2 - 32),
    );
    expect(factory).toBe(CB_FACTORY_V11);
    expect(create.startsWith("0x3ffba36f")).toBe(true); // createAccount(bytes[],uint256)
    expect(create).toContain(owners[0].slice(2));
    const [{ ownerIndex }] = decodeAbiParameters(
      [{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }],
      inner,
    );
    expect(ownerIndex).toBe(0n);
    // Linked devices (no creation owners): the bare 1271 wrapper.
    const { note: linked } = await passkeyNote({ withInit: false });
    expect(sliceHex(onchainSignature(linked, CB_FACTORY_V11), -32)).not.toBe(ERC6492_MAGIC);
  });
});

describe("offline verification", () => {
  it("verifies a passkey note and binds the key to the payer account", async () => {
    const { note } = await passkeyNote();
    const v = await verifyNote(decodeNote(encodeNote(note)), ctx);
    expect(v).toMatchObject({ signature: "valid", binding: "account", domain: "ok", time: "ok", ok: true, payer: "proven" });
  });

  it("a linked-device key verifies, but only as keyOnly: an UNVERIFIED payer", async () => {
    const { note } = await passkeyNote({ withInit: false });
    expect(await verifyNote(note, ctx)).toMatchObject({ signature: "valid", binding: "keyOnly", ok: true, payer: "unproven" });
  });

  it("any passkey can sign a 'valid' note naming someone else's account: unproven, never trusted", async () => {
    // The forger's own key, a victim's address, no creation data.
    const { note: victimNote } = await passkeyNote();
    const forger = await softPasskey();
    const forged = await signPasskeyNote({
      chainId: 42220,
      relay: RELAY,
      auth: { ...victimNote.auth, nonce: `0x${"42".repeat(32)}` as Hex },
      signer: forger,
      publicKey: forger.publicKey,
      ownerIndex: 0,
    });
    const v = await verifyNote(forged, ctx);
    expect(v.signature).toBe("valid"); // cryptographically, for SOME key...
    expect(v.payer).toBe("unproven"); // ...which proves nothing about the payer
    // and claiming the victim's creation owners does not help: the key is not among them.
    const sig = forged.sig as Extract<CourierNote["sig"], { kind: "passkey" }>;
    const vsig = victimNote.sig as Extract<CourierNote["sig"], { kind: "passkey" }>;
    const withVictimInit = { ...forged, sig: { ...sig, init: vsig.init } };
    expect((await verifyNote(withVictimInit, ctx)).payer).toBe("unproven");
  });

  it("online owner check: reads isOwnerPublicKey(x, y) on the payer account", async () => {
    const { note, pk } = await passkeyNote({ withInit: false });
    const calls: unknown[] = [];
    const client = (answer: boolean | Error) => ({
      readContract: async (args: unknown) => {
        calls.push(args);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    expect(await confirmPayerKeyOnline(client(true), note)).toBe(true);
    expect(await confirmPayerKeyOnline(client(false), note)).toBe(false);
    expect(await confirmPayerKeyOnline(client(new Error("offline")), note)).toBeUndefined();
    const a = calls[0] as { address: Hex; functionName: string; args: Hex[] };
    expect(a.address).toBe(note.auth.from);
    expect(a.functionName).toBe("isOwnerPublicKey");
    expect((a.args[0] + a.args[1].slice(2)).toLowerCase()).toBe(pk.publicKey.toLowerCase());
  });

  it("creation owners that do not derive the payer address are not a binding", async () => {
    const { note } = await passkeyNote();
    const sig = note.sig as Extract<CourierNote["sig"], { kind: "passkey" }>;
    const other = { ...note, sig: { ...sig, init: { owners: [sig.publicKey], accountNonce: 7n } } };
    expect((await verifyNote(other, ctx)).binding).toBe("keyOnly");
  });

  it.each([
    ["amount", (n: CourierNote) => ({ ...n, auth: { ...n.auth, amount: n.auth.amount * 10n } })],
    ["payee", (n: CourierNote) => ({ ...n, auth: { ...n.auth, to: "0x000000000000000000000000000000000000bEEF" as Hex } })],
    ["tranche", (n: CourierNote) => ({ ...n, auth: { ...n.auth, id: n.auth.id + 1n } })],
    ["expiry", (n: CourierNote) => ({ ...n, auth: { ...n.auth, validBefore: n.auth.validBefore + 1n } })],
    ["nonce", (n: CourierNote) => ({ ...n, auth: { ...n.auth, nonce: `0x${"11".repeat(32)}` as Hex } })],
  ])("a tampered %s fails the signature", async (_f, tamper) => {
    const { note } = await passkeyNote();
    const v = await verifyNote(tamper(note), ctx);
    expect(v.signature).toBe("invalid");
    expect(v.ok).toBe(false);
  });

  it("rejects a high-s signature (the account would)", async () => {
    const { note } = await passkeyNote();
    const sig = note.sig as Extract<CourierNote["sig"], { kind: "passkey" }>;
    const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    expect((await verifyNote({ ...note, sig: { ...sig, s: N - sig.s } }, ctx)).signature).toBe("invalid");
  });

  it("flags wrong chain, wrong relay, expiry and bad windows", async () => {
    const { note } = await passkeyNote();
    expect((await verifyNote(note, { ...ctx, chainId: 11142220 })).domain).toBe("wrongChain");
    expect((await verifyNote(note, { ...ctx, relay: PAYEE })).domain).toBe("wrongRelay");
    const late = await verifyNote(note, { ...ctx, now: Number(note.auth.validBefore) });
    expect(late).toMatchObject({ time: "expired", ok: false });
    expect(late.expiresIn).toBe(0);
    const long = { ...note, auth: { ...note.auth, validBefore: note.auth.validAfter + 31n * 86400n } };
    expect((await verifyNote(long, ctx)).time).toBe("badWindow");
  });

  it("verifies EOA notes by ecrecover", async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const note = await signEoaNote({
      chainId: 42220,
      relay: RELAY,
      auth: buildAuthorization({ from: acct.address, to: PAYEE, id: TRANCHE, amount: 5n, now: NOW }),
      account: acct,
    });
    expect(await verifyNote(note, ctx)).toMatchObject({ signature: "valid", binding: "eoa", ok: true });
    const stolen = { ...note, auth: { ...note.auth, to: acct.address } };
    expect((await verifyNote(stolen, ctx)).ok).toBe(false);
  });
});

describe("unsettled notes are reserved from the balance", () => {
  const ME = "0x00000000000000000000000000000000000000a1" as Hex;
  const item = (o: Partial<OutboxItem>): OutboxItem => ({
    key: Math.random().toString(),
    note: "",
    from: ME,
    to: PAYEE,
    id: "7",
    amount: "100",
    validBefore: NOW + 3600,
    status: "pending",
    createdAt: 0,
    updatedAt: 0,
    ...o,
  });
  const at = (NOW + 60) * 1000;

  it("sums pending, unexpired notes of this account per tranche", () => {
    const r = reservedByTranche(
      [
        item({ amount: "100" }),
        item({ amount: "50" }),
        item({ id: "9", amount: "5" }),
        item({ status: "settled", amount: "1000" }), // already left the chain balance
        item({ status: "canceled", amount: "1000" }),
        item({ validBefore: NOW - 600, amount: "1000" }), // expired (past the clock-skew grace): can never settle
        item({ from: "0x00000000000000000000000000000000000000b2", amount: "1000" }), // another account
        item({ from: undefined, amount: "1" }), // pre-rc1 entry: this device's account
      ],
      ME,
      at,
    );
    expect(Object.fromEntries(r)).toEqual({ "7": 151n, "9": 5n });
    expect(reservedByTranche([item({})], undefined, at).size).toBe(0);
  });

  it("the offline pay screen uses the same reservation", () => {
    const snap = { account: ME, at: 0, tranches: [{ id: "7", balance: "500" }] };
    const avail = availableByTranche(snap, [item({ amount: "120" }), item({ from: "0x00000000000000000000000000000000000000b2" })], at);
    expect(avail.get("7")).toBe(380n);
  });
});
