"use client";

/**
 * Money promised in offline notes this phone signed that have not settled.
 *
 * Until a note is relayed the tokens are still in the payer's wallet on-chain,
 * so every balance the app shows or spends from (home, send, pay, redeem,
 * market) must subtract them, or the payer double-spends by accident: the
 * note's payee would then find the money gone (verify #87, finding 4).
 * useIouBalance applies this to its per-tranche balances, so every caller gets
 * it. Flag off: always empty, and the courier store is never loaded.
 */
import { useEffect, useState } from "react";
import { isCourierEnabled } from "@dovizir/sdk";
import type { Hex } from "viem";
import type { OutboxItem } from "./store";

export type Reserved = Map<string, bigint>; // tranche id (decimal) → amount

const EMPTY: Reserved = new Map();

/**
 * How long past its validBefore a note stays reserved. validBefore comes from
 * the payer's clock, but relay() checks the CHAIN's: a phone clock running
 * ahead of the chain freed the money while the note was still relayable, and
 * the payer double-spent by accident (verify #93, A3). Twice the 5 min
 * validAfter backdate in sign.ts.
 */
export const RESERVE_GRACE_S = 600;

/** Pure: unsettled, unexpired outbox notes of `account`, summed per tranche. */
export function reservedByTranche(outbox: OutboxItem[], account: Hex | undefined, now = Date.now()): Reserved {
  const out: Reserved = new Map();
  if (!account) return out;
  for (const o of outbox) {
    if (o.status !== "pending" || (o.validBefore + RESERVE_GRACE_S) * 1000 <= now) continue;
    // Notes written before `from` was recorded belong to this device's account.
    if (o.from && o.from.toLowerCase() !== account.toLowerCase()) continue;
    out.set(o.id, (out.get(o.id) ?? 0n) + BigInt(o.amount));
  }
  return out;
}

/** Live reservations for `account` (re-read on every courier store change). */
export function useCourierReserved(account: Hex | undefined): Reserved {
  const [reserved, setReserved] = useState<Reserved>(EMPTY);
  useEffect(() => {
    if (!isCourierEnabled() || !account) {
      setReserved(EMPTY);
      return;
    }
    let live = true;
    let off = () => {};
    // Dynamic: the flag-off build never pulls in IndexedDB code for this.
    import("./store")
      .then(({ listOutbox, onCourierStoreChange }) => {
        const load = () =>
          listOutbox()
            .then((o) => live && setReserved(reservedByTranche(o, account)))
            .catch(() => {});
        load();
        off = onCourierStoreChange(load);
      })
      .catch(() => {});
    // Expiry frees a reservation with no store change: re-check each minute.
    const tick = setInterval(() => {
      import("./store").then(({ listOutbox }) =>
        listOutbox().then((o) => live && setReserved(reservedByTranche(o, account))).catch(() => {}),
      );
    }, 60_000);
    return () => {
      live = false;
      off();
      clearInterval(tick);
    };
  }, [account]);
  return reserved;
}
