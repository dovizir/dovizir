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

- There is no fixed cap. The maintainer is paid only through a **claim**: an
  amount, the document's keccak256 hash and link, and a short note.
  `fileClaim`, at most 5 in any 7 days.
- Any sarraf that has **ever** been certified has **7 days** to vote **no**
  (`voteNo`; there is no yes vote), whatever its standing when it votes, so a
  suspension, a floor rise or hawala leaving cannot switch the vote off. The
  weight is the sarraf's backing averaged over the certification
  window up to the moment of filing, the same instant for everyone, so moving
  hawala afterwards cannot vote twice. The claim is **rejected** only if "no" is
  more than **one third** of all backing (averaged the same way). Otherwise it is
  approved: silence passes. There is no override; a rejected claim is never paid
  or owed, and can only be filed again for a new vote.
- `payClaims()` (anyone) pays approved claims to the maintainer, oldest first.
  What the funds cannot cover stays owed. The maintainer can withdraw a claim.
- What exceeds the reserve plus everything still owed goes to the published
  charity list by its shares: `distribute()`, anyone. The reserve is the claims
  approved in the last 365 days, never less than **100,000 USDT**. A new list
  applies 30 days after it is published. With an empty list the money stays. The
  list's governor can be replaced exactly once.
- `donate(amount, note)` only adds money. `recordSacrifice(amount, note)` is the
  maintainer's public declaration of unpaid work; it moves nothing.
- Nothing is ever paid back to a donor or for declared unpaid work. There are no
  debts of sarrafs, and no decertification for money.

## What this does not guarantee

- The chain cannot check a document. It fixes its hash and shows its link; the
  sarrafs have to read it. **If nobody votes, any amount passes**, and a claim can
  take all the treasury's funds (and later income until it is paid).
- Rejecting needs more than a third of **all** backing, including backing of
  addresses that are not certified and cannot vote. A maintainer who holds enough
  backing, or enough sarrafs who do not vote, makes rejection impossible. That
  money is only needed for **about 7 days**: it counts by its average up to the
  filing and can be redeemed right after, at the cost of the deposit charge and
  redeem fee (about 1% of it).
- A rejected claim can be filed again, again and again.
- The maintainer chooses the first charity list and is its first governor.
- The 0.9% redeem fee goes to the `InsuranceFund`, whose payer (`FeeTreasury`)
  lets the maintainer pay it out with a 7-day public delay. **The sarrafs' vote
  does not apply to that money.**
- The maintainer can lower the sarraf cap, pause (bounded) and change the
  paymaster's top-up swap, as before.
