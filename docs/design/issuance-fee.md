# Deposit charge and running-costs treasury

A charge on every deposit pays the depositing sarraf's network fees first and
Dovizir's running costs second. The 0.9% redeem fee is unchanged.

## The charge

| Rule | Value | Where |
|---|---|---|
| Taken from | every deposit, from the first | `ReservePool.deposit` |
| Rate at deployment | 10 bps (0.1%) | `ProtocolGuard.INITIAL_ISSUANCE_FEE_BPS` |
| Ceiling | 30 bps (0.3%) | `ProtocolGuard.MAX_ISSUANCE_FEE_BPS` |
| Lowering | at once; drops an announced raise | `ProtocolGuard.lowerIssuanceFee` |
| Raising | applies 30 days after it is announced | `ProtocolGuard.raiseIssuanceFee` |

`deposit(amount)` mints `amount - fee` hawala and sends `fee` to the
`CostTreasury` in the same transaction. The fee is `ceil(amount * bps / 10000)`.
`issue`, transfers, `migrate` and redemptions are not charged.

## The sarraf's gas comes first

The treasury sets aside, as the sarraf's `gasCredit`, what brings its
charge-bought gas up to **5 USDT plus 0.10 USDT per member, never more than 50 USDT**. Nothing is swapped
during a deposit. `CostTreasury.refill(sarraf)` (anyone; the desk app calls it
after a deposit) swaps the credit for CELO and adds it to the sarraf's tank as
**locked** gas (`DovizirPaymaster.depositLocked`):

- locked CELO pays gas and can never be withdrawn; it is spent before the
  sarraf's own CELO;
- 2 CELO of it per member (about $0.10), at most 200 CELO, is held back from
  ordinary operations,
  so account-security calls (keys, recovery, leaving, moving off a decertified
  desk) can still be paid when the tank is otherwise empty. These are bounded
  per account, as the maintainer's fallback is. **The maintainer's fallback
  stays** for a tank with no reserve left, so a member is never trapped.

A failed USDT top-up never spends locked gas: it uses the sarraf's own free
CELO, or else the maintainer pays and keeps the fail fee.

The treasury does not trust the swap's price. It counts the CELO it actually
received and refuses less than 97% of the value at the pool's 30-minute average
(`TwapPriceRef`, immutable, no owner). The swap itself can be replaced, with 30
days' notice; a replacement can take at most that 3%. A missing or broken swap
or price never blocks a deposit.

## Running costs, reserve and charity (`CostTreasury`)

- The maintainer can withdraw at most **10,000 USDT in any 30 days**, in at most
  8 withdrawals. The cap can only be lowered.
- A reserve of **12 × the cap** stays. Anything above it goes to the published
  charity list by its shares: `distribute()`, anyone. A new list applies 30 days
  after it is published. With an empty list the money stays. The list's
  governor can be replaced exactly once.
- `donate(amount, note)` only adds money. `recordSacrifice(amount, note)` is the
  maintainer's public declaration of unpaid work; it moves nothing.
- Nothing is ever paid back to a donor or the maintainer beyond the cap. There
  are no debts, votes or decertification for money.

## What this does not guarantee

- Costs are not verified on chain: the maintainer can take up to the cap
  whatever the costs were. The cap is the real limit.
- The maintainer chooses the first charity list and is its first governor.
- The 0.9% redeem fee goes to the `InsuranceFund`, whose payer (`FeeTreasury`)
  lets the maintainer pay it out with a 7-day public delay. **The monthly cap
  does not apply to that money.**
- The maintainer can lower the sarraf cap, pause (bounded) and change the
  paymaster's top-up swap, as before.
