/**
 * A sealed payment is two transfers on chain: payer → SealedPay, then
 * SealedPay → recipient (or back to the payer). In a history it is one:
 *   delivered → payer → recipient, at the time it arrived;
 *   returned  → nothing happened;
 *   waiting   → stays as it is, payer → contract ({@link Folded}.contracts).
 * A delivered one whose seal this server made carries `args.sealed`: it was a
 * payment to a name. Any other is, to a history, a transfer made straight to an
 * account (private-reads.ts).
 * Only for histories: balances must keep using the raw events.
 */
import type { IndexedEvent } from "./types.js";

const lc = (a: string | undefined) => (a ?? "").toLowerCase();
const isTransfer = (e: IndexedEvent) => e.contract === "iouToken" && e.event === "TransferSingle";

export interface Folded {
  events: IndexedEvent[];
  /** SealedPay itself: a transfer still naming it has not arrived yet. */
  contracts: Set<string>;
}

/** `made`: is this seal one of this server's (sealed-pay.ts madeHere)? */
export function foldSealed(events: IndexedEvent[], made: (seal: string) => boolean): Folded {
  if (!events.some((e) => e.contract === "sealedPay")) return { events, contracts: new Set() };
  // Chain order matters here: the token's event comes right before Paid and Delivered, right after Returned.
  const ordered = events
    .filter((e) => e.contract === "sealedPay" || isTransfer(e))
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const contracts = new Set<string>();
  /** payer|seal|id|amount → the payer's transfer into the contract. */
  const open = new Map<string, IndexedEvent>();
  const drop = new Set<IndexedEvent>();
  const swap = new Map<IndexedEvent, IndexedEvent>();
  const k = (payer: string, seal: string, t: IndexedEvent) => `${lc(payer)}|${lc(seal)}|${t.args.id}|${t.args.value}`;
  ordered.forEach((e, i) => {
    if (e.contract !== "sealedPay") return;
    let n = e.event === "Returned" ? i + 1 : i - 1;
    // A recipient that is a contract may move hawala itself while it is being paid.
    if (e.event === "Delivered")
      while (n > 0 && ordered[n]!.txHash === e.txHash && !(isTransfer(ordered[n]!) && contracts.has(lc(ordered[n]!.args.from)) && lc(ordered[n]!.args.to) === lc(e.args.to))) n--;
    const near = ordered[n];
    if (!near || !isTransfer(near) || near.txHash !== e.txHash) return;
    if (e.event === "Paid") {
      contracts.add(lc(near.args.to));
      open.set(k(e.args.payer!, e.args.seal!, near), near);
    } else if (e.event === "Delivered" || e.event === "Returned") {
      const id = k(e.args.payer!, e.args.seal!, near);
      const paid = open.get(id);
      if (!paid) return;
      open.delete(id);
      drop.add(paid);
      if (e.event === "Returned") drop.add(near);
      else swap.set(near, { ...near, args: { ...near.args, from: lc(e.args.payer), ...(made(e.args.seal!) ? { sealed: "1" } : {}) } });
    }
  });
  return { events: events.filter((e) => !drop.has(e)).map((e) => swap.get(e) ?? e), contracts };
}
