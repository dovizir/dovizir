# Shop cash-in (v1.1, off by default)

A member shop gives a customer hawala for rial cash, using its sarraf's rate and
oversight. The amounts are small because customer KYC is limited.

**No contract change.** The money is an ordinary sponsored IOU transfer from the
shop to the customer. Orders, limits and permissions live in the indexer and the
app.

**Legal review is required before this is enabled anywhere**: taking cash for a
transferable balance is, in many places, money exchange or money transmission
(licensing, AML record keeping, sanctions screening). Nothing here does any of
that.

## Switching it on

| side | variable | off means |
|---|---|---|
| indexer | `FEATURE_SHOP_CASH_IN=1` | `/cashin/*` is 404, no tables |
| SPA build | `NEXT_PUBLIC_FEATURE_SHOP_CASH_IN=1` | no route, link, nav item or help article; the screens are not in the bundle |

No script sets either. Both are needed. The sarraf then switches on each shop.

## Parties and permissions

- **Sarraf** (certified): switches cash-in on for a shop that is its own member
  with KYC tier 2 (shop), can suspend or switch it off, sets the shop's daily
  limit and commission, sees every cash-in of its shops, and closes disputed
  ones.
- **Shop**: creates orders, confirms cash received, sends the transfer.
- **Customer**: any approved member of any sarraf (not the shop or its sarraf).
  Confirms the amounts.

Membership, tier and certification are read on-chain at every step (enable,
create, confirm, cash received). An unreachable chain refuses the step.

Every route needs a read session; each party sees only its own orders (the
sarraf, its shops'). Outsiders get 404. Customer confirm, shop cash-received,
cancel, dispute, sarraf settings and release also carry an EIP-712
`CashInAction` signature (domain "Dovizir Shop Cash-in", pinned to chain and
ProtocolGuard, single use). The customer and the shop sign the exact amounts.

## Limits

Enforced by the indexer. The defaults are also the hard maxima; environment
variables (whole dollars) can only lower them.

| limit | default and maximum | variable |
|---|---|---|
| one sale | 100 USDT (minimum 1) | `CASH_IN_PER_SALE_USD` |
| one customer, rolling 24 h, all shops and sarrafs | 100 | `CASH_IN_CUSTOMER_DAY_USD` |
| one customer, rolling 30 days, all shops and sarrafs | 300 | `CASH_IN_CUSTOMER_30D_USD` |
| one shop, rolling 24 h | 500, or the sarraf's lower figure | `CASH_IN_SHOP_DAY_USD` |

An amount counts from the moment it is reserved. The shop's is reserved when the
order is created; the customer's when the customer is named (at creation if the
shop scanned them, otherwise when they confirm the shop's code). Cancel and
expiry release it. Unfinished orders (including disputed ones) always count;
completed ones count for the window after completion. A customer has at most one
unfinished order. Check and write happen in one synchronous transaction.

**What the limits do not cover.** They apply to this feature only: a shop can
still send a normal transfer for cash taken outside the app. "Per customer"
means per account; one person with several approved accounts has several
allowances. A second indexer deployment would keep its own counts.

## Rate

The sarraf's posted IRR **sell rate**, plus the shop commission (default 0,
maximum 1%), rounded up to a whole rial. Fixed on the order at creation; both
phones show the same figure before anything is confirmed. No posted rate, no
order.

## Flow and states

```
PENDING ─customer confirms→ CONFIRMED ─shop: cash received→ CASH_RECEIVED ─transfer seen→ COMPLETED
   │                          │                                 │
   └─ cancel / 15 min ────────┘                                 └─ dispute, or 30 min → DISPUTED (sarraf)
      CANCELLED / EXPIRED                                           DISPUTED → COMPLETED or CANCELLED (released)
```

1. The shop enters the amount and either scans the customer's receive code, or
   shows its own code for the customer to scan.
2. The customer checks the two amounts and confirms. Both phones show a 4-digit
   matching code.
3. The shop takes the cash, confirms it, then sends the transfer.
4. The order completes only when the indexer sees a `TransferSingle` with
   exactly that shop, customer and amount, mined after the block at which cash
   was confirmed. One log settles at most one order. If a reorg removes it, the
   order goes back to waiting.

After "cash received" neither side can cancel. A customer who paid a shop that
never pressed the button (or cancelled) can still send the order to the sarraf
for 7 days, if they had confirmed the amounts and did not cancel it
themselves. An order lapses 15 minutes after creation, or after the customer's
confirmation; the screens show the time.

The app never calls unsettled cash "credited": until COMPLETED the customer is
told the hawala has not arrived and that the cash is with the shop.

## What the sarraf is responsible for

- Choosing its shops, and knowing who they are (tier 2 is its own attestation).
- Posting a current sell rate, since shops sell at it.
- Teaching the shop: check the code, take the cash, confirm, then send.
- Watching disputes: hear both sides, make the shop send or return the cash,
  and only then release the order. A released order is never matched again.
- Suspending a shop that misbehaves.
- Any licensing, record keeping and screening its jurisdiction requires.

The protocol gives the customer **no insurance or guarantee** for cash handed to
a shop. A dispute is a message to the sarraf, nothing more.

## Known limits

- Only single transfers settle an order; a batch transfer does not (the app
  sends single ones).
- A shop that sends twice pays twice. The app warns and remembers the send on
  that device only.
- Settlement waits for the indexer, not for finality; a deep reorg beyond
  `REORG_DEPTH` is not re-checked.
- A shop can name a customer in an order without their consent, holding their
  one-order slot until they cancel or it expires (15 minutes).
- An open dispute keeps its amount counted against the shop's and the
  customer's limits until the transfer shows or the sarraf releases it.
- Every page load needs one passkey sign-in for the private reads (the
  indexer's read session, rate limited per IP).
- Personal data: no names, phone numbers or free text are stored, only
  addresses, amounts and times.
