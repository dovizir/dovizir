# Deposit charge, redeem fee and running-costs treasury

A charge on every deposit pays the depositing sarraf's network fees first and
Dovizir's running costs second. A redeem fee also goes to running costs. There
is no insurance fund: buyer protection for online shopping is the escrow
(`shop-escrow.md`), and protocol insurance is future work.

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

## The redeem fee

| Rule | Value | Where |
|---|---|---|
| Taken from | every redemption, rounded down | `ReservePool.redeem` |
| Rate at deployment | 20 bps (0.2%) | `ProtocolGuard.INITIAL_REDEEM_FEE_BPS` |
| Ceiling | 50 bps (0.5%) | `ProtocolGuard.MAX_REDEEM_FEE_BPS` |
| Lowering | at once; drops an announced raise | `ProtocolGuard.lowerRedeemFee` |
| Raising | applies 30 days after it is announced | `ProtocolGuard.raiseRedeemFee` |
| Goes to | the `CostTreasury`, whole | `CostTreasury.recordFee` |

It is added to the treasury's funds under the same claim, reserve and charity
rules as everything else; none of it is set aside for gas. v1 deploys no
`InsuranceFund` and no `FeeTreasury`, so no key can take it any other way.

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
  so account-security calls (keys, recovery, leaving) and moving to another
  sarraf can still be paid when the tank is otherwise empty. These are bounded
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
- **Voting is off at deployment** (held for a later version). Every claim is
  public for 7 days and is then payable; nothing on chain can reject it. The
  maintainer can switch voting on **once, for good** (`enableVoting`, event
  `VotingEnabled`); it applies to claims filed from then on. While it is off the
  app and help texts say only that claims are public with their documents, so
  they need updating when it is switched on.

The rest of this section describes a claim filed **with voting on**:
- Any sarraf that has **ever** been certified has **7 days** to vote **no**
  (`voteNo`; there is no yes vote), whatever its standing when it votes, so a
  suspension, a floor rise or hawala leaving cannot switch the vote off. The
  weight is the sarraf's backing averaged over the certification
  window up to the moment of filing, the same instant for everyone, so moving
  hawala afterwards cannot vote twice. The claim is **rejected** if "no" is
  more than **one third** of all backing (averaged the same way), **or** if more
  than half of the **long-standing** sarrafs, counted one each, vote no.
  Long-standing means certified and backed at or above the exit line for **90
  days** when the claim was filed, and not suspended then
  (`SarrafRegistry.standingCount`). A dip below the line is forgiven if backing
  returns within **7 days**, and the sarraf counts meanwhile (holders can move
  its hawala away free); the dips of one stretch share those 7 days, paid off by
  one day per 12 days backed; with fewer than **3** of them this second
  route is off. Otherwise the claim is approved: silence passes. There is no override; a rejected claim is never paid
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

- **With voting off (as deployed) there is no on-chain limit on costs.** The
  maintainer's claims are checked only by the public seeing them. Charity gets
  what is left.
- The chain cannot check a document. It fixes its hash and shows its link; the
  sarrafs have to read it. **If nobody votes, any amount passes**, and a claim can
  take all the treasury's funds (and later income until it is paid).
- Money can be padded into "all backing" for **about 7 days** (it counts by its
  average up to the filing and can be redeemed right after), which puts the
  one-third route out of reach. The one-each route does not yield to a week's
  money. It does yield to money held longer:
- **Seats in the count can be bought.** A puppet sarraf costs about 5,006 USDT,
  held for about **98 days** (7 to certify, 90 to stand, the rest returned after,
  less the fees). Enough puppets to outnumber the real sarrafs make it
  impossible for the real ones to reject a claim, and enough puppets voting no
  can veto every claim. They are visible on chain for those 98 days, and nothing
  in the contract stops them.
- The count does not exist in the first 90 days or with fewer than 3
  long-standing sarrafs. Suspending real sarrafs (7 days' public notice) removes
  them from it, and can switch it off.
- A sarraf that stays below the line longer than the grace starts its 90 days
  again. After the minimum changes, `SarrafRegistry.sync(sarraf)` (anyone) brings
  its standing up to date; otherwise the next backing change does. Sarrafs that
  ran out of grace are walked over at each filing until someone calls `sync`.
- A rejected claim can be filed again, again and again.
- The maintainer chooses the first charity list and is its first governor.
- The maintainer can lower the sarraf cap, pause (bounded) and change the
  paymaster's top-up swap, as before.
