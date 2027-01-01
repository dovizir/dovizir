/**
 * What a decision's buttons do. The server never sends a transaction: each call
 * is built here from the decision's kind, subject and ref, and every number in
 * the sentence shown before signing is read from the chain, not from the server.
 *
 * `planAction` is run twice: to show the sentence, and again right before the
 * signature. If `basis` changed in between, the new sentence is shown first.
 */
import { BaseError, ContractFunctionRevertedError, isAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { parseIou, SHOP_STATUS, shopEscrowAbi, type MaintainerDecision } from "@dovizir/sdk";
import { costTreasuryAbi, guardAbi, registryAbi } from "@/lib/v1d/abi";
import { claimStatus } from "@/lib/v1d/claims";
import { groupUsdt } from "@/lib/v1d/desk-math";
import { recheckDue } from "@/lib/v1d/new-sarraf";
import { detailsChangedAt, digits, isConsistent } from "./decisions";

export type ActionName =
  | "approveBusiness"
  | "withdrawBusiness"
  | "refundBuyer"
  | "payShop"
  | "splitOrder"
  | "payCosts"
  | "withdrawCost"
  | "pause";

export interface ActionSpec {
  name: ActionName;
  tone: "primary" | "danger" | "plain";
  /** public: written on chain for everyone. private: only its hash goes on chain. */
  reason?: "public" | "private";
  /** Asks how much of the order goes back to the buyer. */
  part?: boolean;
  /** Cannot be taken back, or hurts if pressed by accident: the button is held. */
  hold?: boolean;
}

export function actionsFor(d: MaintainerDecision): ActionSpec[] {
  switch (d.kind) {
    case "business-check":
      return [{ name: "approveBusiness", tone: "primary" }];
    case "business-recheck":
      return [
        { name: "approveBusiness", tone: "primary" },
        { name: "withdrawBusiness", tone: "danger", reason: "public", hold: true },
      ];
    case "order-appeal":
      return [
        { name: "refundBuyer", tone: "primary", reason: "private", hold: true },
        { name: "payShop", tone: "primary", reason: "private", hold: true },
        { name: "splitOrder", tone: "plain", reason: "private", part: true, hold: true },
      ];
    case "cost-claim":
      return d.facts.state === "voted-down"
        ? []
        : [
            { name: "payCosts", tone: "primary" },
            { name: "withdrawCost", tone: "plain", hold: true },
          ];
    case "suspicious":
      return [{ name: "pause", tone: "danger", hold: true }];
    default:
      return []; // gas-low, health: nothing to sign here
  }
}

export interface Contracts {
  sarrafRegistry: Address;
  shopEscrow: Address;
  costTreasury: Address;
  protocolGuard: Address;
}

export interface Request {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
}

/** Message keys under maintainer.say / maintainer.blocked. Times are unix seconds. */
export type SayKey =
  | "approve" | "renew" | "keep" | "withdraw"
  | "refund" | "payShop" | "split"
  | "payCosts" | "payCostsPart" | "withdrawCost"
  | "pause";
export type BlockedKey =
  | "badDecision" | "notYou" | "settled" | "notYet" | "noFunds" | "cooldown" | "alreadyPaused" | "needReason" | "badPart" | "refused" | "detailsChanged" | "detailsUnread";

export type Plan =
  | {
      ok: true;
      request: Request;
      say: SayKey;
      values: Record<string, string>;
      /** Values to print as dates. */
      dates?: Record<string, number>;
      /** Everything the sentence rests on; a different one must be read again. */
      basis: string;
    }
  | { ok: false; why: BlockedKey; until?: number };

export const MAX_REASON = 200;
const ZERO_HASH = `0x${"0".repeat(64)}` as Hex;
const DAY = 86_400;
/** SarrafRegistry.SUSPEND_NOTICE, ProtocolGuard.PAUSE_MAX and COOLDOWN. */
const NOTICE = 7 * DAY;
const PAUSE_MAX = 3 * DAY;
const COOLDOWN = 7 * DAY;

type Reader = Pick<PublicClient, "readContract" | "getBlock" | "simulateContract">;

const partOf = (s: string): bigint => {
  try {
    return parseIou(s);
  } catch {
    return -1n;
  }
};
const blocked = (why: BlockedKey, until?: number): Plan => ({ ok: false, why, until });
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The details a business check is about, and what the server holds at this moment. */
export interface GivenVersion {
  about: number | null;
  readVersion: () => Promise<number>;
  /** The same, and the server notes that `about` is what the approver has on the screen: the approval answers that version only. */
  record: () => Promise<number>;
}

/** `signing`: the wallet comes next. Throws only when the chain cannot be read; every refusal is a Plan. */
export async function planAction(
  pc: Reader,
  c: Contracts,
  account: Address,
  d: MaintainerDecision,
  action: ActionSpec,
  input: { reason?: string; part?: string; given?: GivenVersion; signing?: boolean } = {},
): Promise<Plan> {
  const reason = input.reason?.trim() ?? "";
  // Only an action this kind has, on a decision that is what its id says.
  if (!isConsistent(d) || !actionsFor(d).some((a) => a.name === action.name)) return blocked("badDecision");
  const plan = await build(pc, c, account, d, action.name, reason, input.part ?? "");
  if (!plan.ok) return plan;
  if (action.reason && !reason) return blocked("needReason");
  try {
    await pc.simulateContract({ ...plan.request, account } as never);
  } catch (e) {
    if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return blocked("refused");
    throw e;
  }
  // Last, so that as little time as possible is left for a change. One that still comes in between keeps its own check open.
  if (action.name === "approveBusiness") {
    const { given } = input;
    if (!given || given.about === null) return blocked("detailsUnread");
    try {
      if ((await (input.signing ? given.record() : given.readVersion())) !== given.about) return blocked("detailsChanged");
    } catch {
      return blocked("detailsUnread");
    }
  }
  return plan;
}

async function build(pc: Reader, c: Contracts, account: Address, d: MaintainerDecision, name: ActionName, reason: string, part: string): Promise<Plan> {
  const now = async () => Number((await pc.getBlock({ blockTag: "latest" })).timestamp);

  if (name === "approveBusiness" || name === "withdrawBusiness") {
    const who = d.subject;
    if (!who || !isAddress(who, { strict: false })) return blocked("badDecision");
    const r = { address: c.sarrafRegistry, abi: registryAbi } as const;
    const [approver, at, ends, t] = await Promise.all([
      pc.readContract({ ...r, functionName: "businessApprover" }),
      pc.readContract({ ...r, functionName: "businessApprovedAt", args: [who] }),
      pc.readContract({ ...r, functionName: "approvalEndsAt", args: [who] }),
      now(),
    ]);
    if (!eq(approver, account)) return blocked("notYou");
    const ended = ends !== 0n && t >= Number(ends);
    const approved = at !== 0n && !ended;
    if (name === "withdrawBusiness") {
      if (!approved || ends !== 0n) return blocked("settled");
      return {
        ok: true,
        request: { ...r, functionName: "withdrawBusinessApproval", args: [who, reason] },
        say: "withdraw",
        values: { who },
        dates: { date: t + NOTICE },
        basis: `withdraw:${who}:${at}`,
      };
    }
    // In force, and given after whatever opened this (a change of details, or a year passing): somebody already looked.
    // A change in the very second of the approval is still open on the server, so it is here too; and so is one the
    // approver had not seen, where the recheck names that later approval.
    const changed = detailsChangedAt(d);
    const doubted = digits(d.facts.approvedAt) ?? 0n;
    if (approved && ends === 0n && (changed !== null ? at > changed && at > doubted : !recheckDue(Number(at), t))) return blocked("settled");
    return {
      ok: true,
      request: { ...r, functionName: "approveBusiness", args: [who] },
      say: !approved ? "approve" : ends !== 0n ? "keep" : "renew",
      values: { who },
      basis: `approve:${who}:${at}:${ends}`,
    };
  }

  if (name === "refundBuyer" || name === "payShop" || name === "splitOrder") {
    const id = digits(d.ref);
    if (id === null || BigInt(c.shopEscrow) === 0n) return blocked("badDecision");
    const e = { address: c.shopEscrow, abi: shopEscrowAbi } as const;
    const [judge, o] = await Promise.all([
      pc.readContract({ ...e, functionName: "maintainer" }),
      pc.readContract({ ...e, functionName: "orderOf", args: [id] }),
    ]);
    if (!eq(judge, account)) return blocked("notYou");
    // A different shop than the one on the page: do not sign for it.
    if (d.subject && !eq(o.shop, d.subject)) return blocked("badDecision");
    const status = SHOP_STATUS[o.status];
    if (status !== "appealed" && status !== "disputed") return blocked("settled");
    const toBuyer = name === "refundBuyer" ? o.amount : name === "payShop" ? 0n : partOf(part);
    // All or nothing has its own button, so a slip of a digit cannot become one.
    if (name === "splitOrder" && (toBuyer <= 0n || toBuyer >= o.amount)) return blocked("badPart");
    return {
      ok: true,
      // The hash of the reason takes the place of ZERO_HASH at the signature.
      request: { address: c.shopEscrow, abi: shopEscrowAbi as unknown as Abi, functionName: "decide", args: [id, toBuyer, ZERO_HASH] },
      say: name === "refundBuyer" ? "refund" : name === "payShop" ? "payShop" : "split",
      values: {
        id: String(id),
        amount: groupUsdt(o.amount),
        ...(name === "splitOrder" ? { toBuyer: groupUsdt(toBuyer), toShop: groupUsdt(o.amount - toBuyer) } : {}),
      },
      basis: `${name}:${id}:${o.amount}:${toBuyer}:${status}`,
    };
  }

  if (name === "payCosts" || name === "withdrawCost") {
    const id = digits(d.ref);
    if (id === null || BigInt(c.costTreasury) === 0n) return blocked("badDecision");
    const t = { address: c.costTreasury, abi: costTreasuryAbi } as const;
    const [owner, count, due, funds, at] = await Promise.all([
      // The treasury's own maintainer: that address is the one it pays.
      pc.readContract({ address: c.costTreasury, abi: guardAbi, functionName: "maintainer" }),
      pc.readContract({ ...t, functionName: "claimCount" }),
      pc.readContract({ ...t, functionName: "claimsDue" }),
      pc.readContract({ ...t, functionName: "funds" }),
      now(),
    ]);
    if (!eq(owner, account)) return blocked("notYou");
    if (id >= count) return blocked("badDecision");
    const [claim, rejected] = await Promise.all([
      pc.readContract({ ...t, functionName: "claimAt", args: [id] }),
      pc.readContract({ ...t, functionName: "isRejected", args: [id] }),
    ]);
    const status = claimStatus(claim, rejected, at);
    const shown = String(id + 1n); // as the Money tab and the public list number them
    if (name === "withdrawCost") {
      if (claim.withdrawn || claim.paid >= claim.amount) return blocked("settled");
      return {
        ok: true,
        request: { ...t, functionName: "withdrawClaim", args: [id] },
        say: "withdrawCost",
        values: { id: shown, amount: groupUsdt(claim.amount - claim.paid) },
        basis: `withdrawCost:${id}:${claim.paid}`,
      };
    }
    if (status === "voting") return blocked("notYet", Number(claim.filedAt) + 7 * DAY);
    if (status !== "owed") return blocked("settled");
    if (funds === 0n) return blocked("noFunds");
    // payClaims pays every accepted claim, oldest first, not only this one.
    const total = due < funds ? due : funds;
    return {
      ok: true,
      request: { ...t, functionName: "payClaims", args: [] },
      say: due > funds ? "payCostsPart" : "payCosts",
      values: { total: groupUsdt(total), due: groupUsdt(due), to: owner },
      basis: `payCosts:${total}:${due}`,
    };
  }

  const g = { address: c.protocolGuard, abi: guardAbi } as const;
  const [owner, until, t] = await Promise.all([
    pc.readContract({ ...g, functionName: "maintainer" }),
    pc.readContract({ ...g, functionName: "pausedUntil" }),
    now(),
  ]);
  if (!eq(owner, account)) return blocked("notYou");
  if (t < Number(until)) return blocked("alreadyPaused", Number(until));
  if (until !== 0n && t < Number(until) + COOLDOWN) return blocked("cooldown", Number(until) + COOLDOWN);
  return {
    ok: true,
    request: { ...g, functionName: "pause", args: [] },
    say: "pause",
    values: {},
    dates: { date: t + PAUSE_MAX },
    basis: `pause:${until}`,
  };
}

/** The same call with the hash of the private reason in it. */
export const withReasonHash = (r: Request, hash: Hex): Request =>
  r.functionName === "decide" ? { ...r, args: [r.args[0], r.args[1], hash] } : r;
