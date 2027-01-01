/**
 * Toman through representatives (نماینده): the signed off-chain messages.
 * Every domain is pinned to the deployment (chainId + verifyingContract =
 * ProtocolGuard), and the indexer rebuilds every message from the request, so
 * a signature for one purpose or deployment never verifies for another.
 * Verification goes through the chain client: passkey smart accounts
 * (ERC-1271 / ERC-6492) and plain EOAs both work.
 *
 *  - NameCheck:         the member's OWN sarraf attests the member's checked
 *                       name (in person, or through a KYC service). The name
 *                       never goes on chain; the indexer keeps it encrypted.
 *  - TomanAction:       one party acts on the toman records (the sarraf
 *                       appoints / pauses a representative, a representative
 *                       accepts the کارتخوان risks, the maintainer sets limits).
 *  - TomanLedgerSign:   one side co-signs a batch of ledger entry hashes. An
 *                       entry counts toward the balance only once BOTH the
 *                       representative and the sarraf have signed it.
 *  - TomanLedgerEntry:  the entry itself; its EIP-712 hash is the entry hash.
 */
import { encodeAbiParameters, hashTypedData, type Address, type Hex } from "viem";
import { deploymentDomain } from "./domain";

export const TOMAN_DOMAIN_NAME = "Dovizir Toman";
export const TOMAN_DOMAIN_VERSION = "1";
/** Longest lifetime the indexer accepts for a signed toman message (|now − issuedAt|). */
export const TOMAN_AUTH_TTL_SECONDS = 600;

export const tomanDomain = (chainId: number, guard: Address) =>
  deploymentDomain(TOMAN_DOMAIN_NAME, TOMAN_DOMAIN_VERSION, chainId, guard);

export type NameCheckMethod = "in-person" | "service";

export interface NameCheck {
  sarraf: Address;
  member: Address;
  /** The name as on the ID card, trimmed, 1..100 characters. */
  name: string;
  method: NameCheckMethod;
  issuedAt: bigint; // unix seconds; fresh, and newer than the stored check
}

export function buildNameCheckTypedData(c: NameCheck, chainId: number, guard: Address) {
  return {
    domain: tomanDomain(chainId, guard),
    types: {
      NameCheck: [
        { name: "sarraf", type: "address" },
        { name: "member", type: "address" },
        { name: "name", type: "string" },
        { name: "method", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "NameCheck" as const,
    message: c,
  };
}

/**
 *   action           signer          subject           payload
 *   "appoint"        sarraf          representative    tomanRepPayload(...)
 *   "accept-pos"     representative  representative    TOMAN_POS_RISKS_VERSION
 *   "settings"       maintainer      "toman"           canonical settings JSON
 */
export type TomanActionName = "appoint" | "accept-pos" | "settings";

export interface TomanAction {
  party: Address;
  subject: string;
  action: TomanActionName;
  payload: string;
  issuedAt: bigint;
}

/** The two کارتخوان risks the representative accepts (reader cut-off; taxed as sales). */
export const TOMAN_POS_RISKS_VERSION = "pos-risks-v1";

export function buildTomanActionTypedData(a: TomanAction, chainId: number, guard: Address) {
  return {
    domain: tomanDomain(chainId, guard),
    types: {
      TomanAction: [
        { name: "party", type: "address" },
        { name: "subject", type: "string" },
        { name: "action", type: "string" },
        { name: "payload", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "TomanAction" as const,
    message: a,
  };
}

export type TomanRepKind = "branch" | "shop";
/** Ways a representative pays toman out, and receives it. */
export type TomanPayWay = "card" | "pol" | "paya" | "satna";
export type TomanReceiveWay = "pos" | "transfer" | "cash";

export interface TomanRepTerms {
  kind: TomanRepKind;
  /** Toman, whole. Required: the most the sarraf can afford to lose. */
  ceiling: string;
  /** Toman, whole. Agreed with the representative. */
  workingAmount: string;
  pays: TomanPayWay[];
  receives: TomanReceiveWay[];
  /** What the representative earns on the sarraf's toman received and paid (starts at 10 = 0.1%). */
  commissionBps: number;
  paused: boolean;
}

/** Canonical payload of an "appoint" action (ways sorted, so order never matters). */
export function tomanRepPayload(t: TomanRepTerms): string {
  return [
    t.kind,
    t.ceiling,
    t.workingAmount,
    [...t.pays].sort().join(","),
    [...t.receives].sort().join(","),
    t.commissionBps,
    t.paused ? 1 : 0,
  ].join("|");
}

export type TomanEntryKind =
  | "receive"
  | "pay"
  | "commission"
  | "bank-fee"
  | "move"
  | "handover-sent"
  | "handover-confirmed"
  | "buy-with-hawala";

export interface TomanLedgerEntry {
  representative: Address;
  sarraf: Address;
  seq: bigint;
  kind: TomanEntryKind;
  /** Toman, whole. */
  amount: bigint;
  /** The representative's account it moved through ("" if none). */
  account: string;
  /** For "move": the receiving account ("" otherwise). */
  toAccount: string;
  /** card | pol | paya | satna | pos | transfer | cash | "" */
  method: string;
  /** The deal / receipt / handover this entry belongs to ("" if none). */
  ref: string;
  /** For "buy-with-hawala": USDT base units (6dp); 0 otherwise. */
  usdt: bigint;
  /** For "buy-with-hawala": the mid rate, toman per USDT; 0 otherwise. */
  rate: bigint;
  prevHash: Hex;
  createdAt: bigint;
}

export function buildTomanLedgerEntryTypedData(e: TomanLedgerEntry, chainId: number, guard: Address) {
  return {
    domain: tomanDomain(chainId, guard),
    types: {
      TomanLedgerEntry: [
        { name: "representative", type: "address" },
        { name: "sarraf", type: "address" },
        { name: "seq", type: "uint256" },
        { name: "kind", type: "string" },
        { name: "amount", type: "uint256" },
        { name: "account", type: "string" },
        { name: "toAccount", type: "string" },
        { name: "method", type: "string" },
        { name: "ref", type: "string" },
        { name: "usdt", type: "uint256" },
        { name: "rate", type: "uint256" },
        { name: "prevHash", type: "bytes32" },
        { name: "createdAt", type: "uint256" },
      ],
    },
    primaryType: "TomanLedgerEntry" as const,
    message: e,
  };
}

export function tomanEntryHash(e: TomanLedgerEntry, chainId: number, guard: Address): Hex {
  return hashTypedData(buildTomanLedgerEntryTypedData(e, chainId, guard) as never);
}

export interface TomanLedgerSign {
  /** The signer: the representative or the sarraf. */
  party: Address;
  representative: Address;
  entries: Hex[];
  issuedAt: bigint;
}

export function buildTomanLedgerSignTypedData(s: TomanLedgerSign, chainId: number, guard: Address) {
  return {
    domain: tomanDomain(chainId, guard),
    types: {
      TomanLedgerSign: [
        { name: "party", type: "address" },
        { name: "representative", type: "address" },
        { name: "entries", type: "bytes32[]" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "TomanLedgerSign" as const,
    message: s,
  };
}


// ----------------------------------------------------------------- the escrow

/** TomanEscrow deal kinds (the first word of the funding `data`). */
export const TOMAN_KIND_SALE = 1;
export const TOMAN_KIND_PURCHASE = 2;
export const TOMAN_KIND_FLOAT = 3;

/** One part as the funder sends it: `who` pays (sale) or confirms (purchase); `payee` only for a sale. */
export interface TomanLeg {
  amount: bigint;
  who: Address;
  payee: Address;
}

const LEG_TUPLE = {
  type: "tuple[]",
  components: [
    { name: "amount", type: "uint256" },
    { name: "who", type: "address" },
    { name: "payee", type: "address" },
  ],
} as const;

/**
 * `data` of a funding transfer: safeTransferFrom(from, escrow, tranche, amount, data)
 * with data = abi.encode(uint8 kind, address other, uint256 finish, Leg[] legs).
 * Flow 1 (a sale at a representative): kind 1, other = the deal's sarraf, finish 0
 * (the escrow's 15-minute shop window), one leg paid to the sarraf and, for the
 * representative's own toman, one paid to the representative.
 */
export function tomanDealData(kind: number, other: Address, finish: bigint, legs: TomanLeg[]): Hex {
  return encodeAbiParameters(
    [{ type: "uint8" }, { type: "address" }, { type: "uint256" }, LEG_TUPLE],
    [kind, other, finish, legs.map((l) => ({ amount: l.amount, who: l.who, payee: l.payee }))],
  );
}

// ----------------------------------------------------------------- the rates' cost

/**
 * What one USDT can cost a sarraf in the toman flows, in basis points (the
 * design's table): its representative's 0.1% each way, Dovizir's fee only when
 * hawala is redeemed (0.2%) or newly deposited (0.1%), and the banks' fees on
 * top (about 0.02% by پل, 0.04%–0.11% by کارت به کارت).
 */
export const TOMAN_COST_BPS = {
  representative: { buy: 10, sell: 10 },
  dovizirMost: { buy: 20, sell: 10 },
  bank: { pol: 2, cardLow: 4, cardHigh: 11 },
} as const;

/** A buy and sell rate closer than this (about 0.6%) can lose money: the desk warns before publishing. */
export const TOMAN_SAFE_SPREAD_BPS = 60;

/** (sell − buy) / buy in basis points, rounded down (any unit, rial or toman); null when a rate is missing or not positive. */
export function rateSpreadBps(buy: bigint, sell: bigint): number | null {
  if (buy <= 0n || sell <= 0n) return null;
  return Number(((sell - buy) * 10_000n) / buy);
}

/** True when the sarraf should be warned: the spread is under {TOMAN_SAFE_SPREAD_BPS} (a buy above the sell too). */
export function rateCostWarning(buy: bigint, sell: bigint): boolean {
  const s = rateSpreadBps(buy, sell);
  return s !== null && s < TOMAN_SAFE_SPREAD_BPS;
}

// ----------------------------------------------------------------- disputes

/** TomanEscrow's CONFIRM_WINDOW: how long the receiver of a sent part has to answer (not counting pauses). */
export const TOMAN_CONFIRM_WINDOW_S = 3 * 86_400;

/** "There is a problem": the escrow's reasons (0 is the escrow's own: no answer in {TOMAN_CONFIRM_WINDOW_S}, and no receipt with a code to rely on). */
export const TOMAN_DISPUTE_REASONS = { notReceived: 1, wrongAmount: 2, wrongCard: 3, fakeReceipt: 4 } as const;
export type TomanDisputeReason = 0 | 1 | 2 | 3 | 4;

/** TomanEscrow's own EIP-712 domain (its `splitDigest`): not the toman records' domain. */
export const TOMAN_ESCROW_DOMAIN_NAME = "Dovizir TomanEscrow";
export const TOMAN_ESCROW_DOMAIN_VERSION = "1";

/**
 * The split both sides of a disputed (or undecided) part sign: `toPayee` of
 * the part's hawala to its payee, the rest back to its owner. One side signs
 * and shares the signature; the other submits `splitBySignatures` itself,
 * leaving its own signature empty.
 */
export function buildTomanSplitTypedData(dealId: bigint, partId: bigint, toPayee: bigint, chainId: number, escrow: Address) {
  return {
    domain: { name: TOMAN_ESCROW_DOMAIN_NAME, version: TOMAN_ESCROW_DOMAIN_VERSION, chainId, verifyingContract: escrow },
    types: {
      Split: [
        { name: "dealId", type: "uint256" },
        { name: "partId", type: "uint256" },
        { name: "toPayee", type: "uint256" },
      ],
    },
    primaryType: "Split" as const,
    message: { dealId, partId, toPayee },
  };
}

/** What the escrow's splitDigest returns for the same split. */
export const tomanSplitDigest = (dealId: bigint, partId: bigint, toPayee: bigint, chainId: number, escrow: Address): Hex =>
  hashTypedData(buildTomanSplitTypedData(dealId, partId, toPayee, chainId, escrow));

/**
 * "Not received", signed by the part's confirmer and sent to the escrow
 * (`disputeBySignature`) by anyone: for a receiver whose own step nobody pays
 * for (an empty tank, no sarraf). It only ever stops a release.
 */
export function buildTomanNotReceivedTypedData(dealId: bigint, partId: bigint, reason: Exclude<TomanDisputeReason, 0>, chainId: number, escrow: Address) {
  return {
    domain: { name: TOMAN_ESCROW_DOMAIN_NAME, version: TOMAN_ESCROW_DOMAIN_VERSION, chainId, verifyingContract: escrow },
    types: {
      NotReceived: [
        { name: "dealId", type: "uint256" },
        { name: "partId", type: "uint256" },
        { name: "reason", type: "uint8" },
      ],
    },
    primaryType: "NotReceived" as const,
    message: { dealId, partId, reason },
  };
}

/** What the escrow's notReceivedDigest returns for the same answer. */
export const tomanNotReceivedDigest = (dealId: bigint, partId: bigint, reason: Exclude<TomanDisputeReason, 0>, chainId: number, escrow: Address): Hex =>
  hashTypedData(buildTomanNotReceivedTypedData(dealId, partId, reason, chainId, escrow));

/** The hawala to the payee when `arrived` of the part's `toman` arrived: proportional, rounded down. */
export function toPayeeFor(amount: bigint, toman: bigint, arrived: bigint): bigint {
  if (toman <= 0n || arrived <= 0n) return 0n;
  if (arrived >= toman) return amount;
  return (amount * arrived) / toman;
}
