/**
 * v1.1 courier mode: settled and cancelled offline notes, per account.
 * Pure — events in, JSON out. Served as GET /courier/:addr.
 *
 * The indexer only ever sees notes that reached the chain (CourierTransfer,
 * AuthorizationCanceled). An unrelayed note exists only on the two phones —
 * by design: it is a promise, not a payment, until it appears here.
 */
import type { IndexedEvent } from "./types.js";

export interface CourierRow {
  kind: "settled" | "canceled";
  direction: "in" | "out";
  counterparty?: string;
  nonce: string;
  tranche?: string;
  amount?: string;
  relayer?: string;
  txHash: string;
  blockNumber: number;
  blockTime: number;
}

const lc = (a: string | undefined) => (a ?? "").toLowerCase();

export function courierActivity(events: IndexedEvent[], account: string, limit = 200): CourierRow[] {
  const me = lc(account);
  const rows: CourierRow[] = [];
  for (const e of events) {
    if (e.contract !== "courierRelay") continue;
    const base = { nonce: lc(e.args.nonce), txHash: e.txHash, blockNumber: e.blockNumber, blockTime: e.blockTime };
    if (e.event === "CourierTransfer") {
      const from = lc(e.args.from);
      const to = lc(e.args.to);
      if (from !== me && to !== me) continue;
      rows.push({
        kind: "settled",
        direction: to === me ? "in" : "out",
        counterparty: to === me ? from : to,
        tranche: e.args.id,
        amount: e.args.amount,
        relayer: lc(e.args.relayer),
        ...base,
      });
    } else if (e.event === "AuthorizationCanceled" && lc(e.args.from) === me) {
      rows.push({ kind: "canceled", direction: "out", ...base });
    }
  }
  return rows.reverse().slice(0, limit);
}
