# Security Policy

## Status
Dovizir v1 is early software. **Nothing limits what a bug or a stolen account can cost.** In plain words:

- **No balance, sarraf or total limits by default.** Wallet balances, a sarraf's hawala (one per USDT it deposited) and the total held in the pooled reserve are all unlimited. The maintainer can set wallet and sarraf caps later in `ProtocolGuard`; the sarraf cap applies at `deposit()` (and migration), the wallet cap never blocks a deposit or a payout from an escrow or a sealed payment, so a payment made through one can take a wallet above its cap.
- **A sarraf can skip its own 24 h redeem wait through a member it controls:** deposit, give the hawala to that member, and the member redeems at once, at the usual redeem fee. It is a speed bump, not a guarantee, and an uncertified sarraf with a member can do the same. A certified sarraf can move the certification floor for a short time at the price of the fee.
- **The contracts are not audited.**
- **A sarraf without a certification can take customers.** Nobody has checked it. It adds an account only with that account's own signed consent (one sarraf, one use, at most 30 days), while it holds at least 1 USDT of backing and a minimum network-fee balance (100 CELO at first; the maintainer may set 1 to 1,000). It can hand its hawala to its own members; each unit is backed 1:1 like any other, and holders can send, redeem and move it. It cannot take moves in, start a recovery, run shop orders or toman deals, judge, or vote before its first certification, and the app shows it only to people it invited. The app says it is new. Nobody has to rely on its word: it cannot register whose a phone number or email is, and its members make no toman deals, where the other side pays against a name the sarraf checked. It and its members have small daily limits of their own for lookups, new handles and recovery messages.
- **What Dovizir pays for all never-certified sarrafs together is bounded:** 20 account-security actions and 20 moves a day in total, however many such sarrafs exist (up to twice that on the first day after an idle one). Strangers can use up that shared amount; members of a new sarraf with an empty tank then wait, or pay their own network fee.
- **A certified sarraf can still add an account without its consent** (an account that is already someone's member cannot be taken).
- **Nobody becomes a member before their sarraf checked who they are (KYC), from the first dollar.** Adding an account records a level in the same step: 1, the person; 2, also the shop's address and business, which an online shop needs. What the contract records is the sarraf's own word; it cannot tell whether the check was real. The documents stay with the sarraf; Dovizir stores none. After a move the new sarraf does its own check.
- **KYC does not gate receiving.** Hawala can be sent to an address that is nobody's member, as with any token. Such an account can send, redeem and move it, and pays its own network fee. Losing a membership or a level never stops that either.
- **The name typed in a join request** is deleted from the server's database and its log within a minute of the sarraf adding or dismissing the account (also if the account left again at once), and after 30 days if nobody answers. While a backup is being made, it goes a minute after that. Backups leave these requests out.
- **Certification needs two things:** the 7-day average, which the contract measures, and an approval of the business, given by one address (the approver) after a check outside the chain. The approver can do nothing else. A stolen approver key can approve sarrafs that were not checked (they still need the average) or start withdrawals, which take 7 days and can be undone; the maintainer can replace the approver at once. When an approval ends the certification ends with it; no money is touched, and members can send, redeem and move.
- **A handle is a name somebody chose, not a checked identity.** Names that read as Dovizir or its staff are reserved, an account takes at most three handles a year, and its sarraf or the maintainer can take one away for good; no handle is ever used twice. The list of reserved names cannot hold every similar spelling.
- **The maintainer can suspend a sarraf** after 7 days' public notice, with a public reason, and lift it at once. It can suspend any or all of them. A suspension stops new members, hand-outs, recoveries and moves in; it never touches money or blocks a member or holder.
- **Anyone can move hawala to any sarraf that accepts, without its approval, but nobody becomes its member by moving:** it pays nothing for them until it adds them. Moving ends the old membership, so until approved the account cannot pay with sponsored gas (only move and secure itself). Free moves also mean one pool of backing can be shuttled between certified sarrafs (through accounts the same person controls), so each is above the 90% line at the moment it needs to be.
- **A move to another sarraf is sponsored even when the old one cannot or will not pay** (empty tank, daily quota spent, member removed or already moved): only if the move can happen (at least 1 USDT held, the target certified, accepting and with no announced suspension), at most one per account per day and 20 per sarraf per day, and at most 6 per account for good when Dovizir pays. Beyond that, or if Dovizir's balance is empty, the account pays its own network fee.
- **While suspended a sarraf cannot start a new recovery** for its members (spare device, twelve words or Dovizir recovery remain). One it filed before the suspension applied, including during the 7 days' notice, can still be executed; the account can cancel it.
- **Each sarraf pays its members' network fees** from a balance (tank) it fills. If it runs out, its members cannot send free until it is filled; their money is safe, and account-security actions still work (bounded, paid by Dovizir). The sarraf, not Dovizir, can stop sponsorship of its own members' payments by withdrawing its tank; members can always redeem or leave. Gas bought with a sarraf's deposit charges cannot be withdrawn, and a small part of it per member is kept for account-security actions.
- **The USDT top-up swaps at a public Uniswap pool**, with a signed minimum (98% of the spot price the app read). The maintainer can point the paymaster at another swap; it cannot take a top-up below that minimum.
- **Who judges a toman dispute is drawn by chance, and nobody in the deal or in the pool of judges can steer it.** The draw uses the hash of a block that does not exist yet when the dispute opens, and only sarrafs that were already in the pool take part. A sarraf that leaves the pool later only gives up its own turn. Two things remain. Whoever orders Celo's blocks has some influence on a block's hash. And if nobody draws for about 2 hours and 15 minutes, a new block is used; our server draws within seconds, and anyone may. Sarrafs who work together are still each drawn as often as any other, so with few judges in the pool a dishonest one is drawn often.
- **A sarraf never judges a toman dispute of a customer it has, or ever had, as a member.** The contract remembers every membership, so removing the customer first does not help. The contract cannot know about friendships: a sarraf that works with one side but never had the customer as a member can be drawn. Each side may refuse one judge.
- **Strangers cannot empty a sarraf's tank through toman deals.** Anybody can open a toman sale that names a sarraf. If that customer's own sarraf cannot pay for a step, such as "not received", the deal's sarraf pays. This is limited: 5 steps a day for one such customer, 20 a day for all customers of the same other sarraf, and never from the last part of the tank (on Celo the last 30 CELO) or from what it keeps for account security. Below that line Dovizir pays, at most 10 such steps a day per sarraf. Accounts that never had a certified sarraf get nothing and pay their own network fee. What remains: a certified sarraf that adds false customers can cost another sarraf up to 20 steps a day while its tank is above that line, and a sarraf's own members can still use its tank within their daily limits.
- **The pause lasts at most 72 hours** (then a 7-day cooldown) and **cannot fix a bug:** the contracts are immutable.
- **Tether can freeze the reserve** (the USDT held by the pool).
- **An account without recovery words holds less than 1,000** (hawala, all tranches), enforced by `IouToken` on every way of receiving. It is a limit on receiving, not a custody guarantee: see "Account recovery".
- Account-takeover protections (outflow limits, a delay for new recipients, stronger recovery) are not built yet.

## Account recovery
Every method is another way into the account. Whatever gets in has full control; Coinbase Smart Wallet owners are equal.

| Method | On by | Takes effect | Main risk |
|---|---|---|---|
| Spare device (passkey) | the account | at once | whoever unlocks it |
| Twelve words (secp256k1 owner, BIP-39/44, made and kept on the device) | the account, required to hold 1,000+ | at once | anyone who reads them; phishing |
| Sarraf (`RecoveryModule`) | on-chain opt-in | 72 h, cancellable | a dishonest sarraf |
| Dovizir, phone + email (`RecoveryModule`) | on-chain opt-in plus two verified contacts | 7 days, cancellable | SIM swap and email takeover together, a dishonest or compromised Dovizir |
| Hardware wallet (desk) | the account | at once | the device with its PIN, or its own backup words |

- **The server holds no recovery key.** It only queues a request after one-time codes on both phone and email; a person reviews it (comparing a 12-digit code of the new phone read out by another channel, since the queued key comes from our server) and signs `initiateDovizir` with a dedicated wallet (`dovizirRecoverer`, replaceable only by the maintainer). The chain enforces the opt-in, the 7-day wait, the veto and at most 5 starts a day for all accounts together.
- **The two recoveries cannot overtake each other.** A request filed while the other is pending becomes ready at least 72 h after the earlier one.
- **A recovery removes every other owner**: other devices, the twelve words, the hardware wallet. The 1,000 limit returns until new words are set up.
- **The no-words limit cannot force anyone to keep words.** An account can remove the key itself (the app refuses from 1,000 up, the contract cannot). It keeps what it holds and can send or redeem it, but receives nothing until words are back. A custom smart contract that claims to have words only removes its own protection.
- **What the limit reveals:** a payer who tries amounts can learn how close to 1,000 a recipient without words is (balances are public on chain anyway).
- **Residual risks we accept:** a dishonest maintainer can appoint a recovery key and start recovery of any account that opted in (not of others), and the only defence is the owner's veto within 7 days; a compromised server can put false requests in the queue, serve a false app, or suppress push alerts (the chain's events are also watched by `ops/prod/health.mjs`); someone who knows a person's phone and email can use up their hourly code attempts; contacts are stored only as keyed hashes, so after a server restart the "recovery started" message is not repeated to them (push still is).

## Reporting a vulnerability
- **Email:** security@dovizir.com. Include what you found, how to reproduce it, and the impact you expect.
- **Please don't** open a public issue, exploit a bug beyond what is needed to show it, or touch funds that aren't yours.
- **We aim to** acknowledge within 72 hours, agree a fix timeline with you, and publish the fix and an advisory once users are safe.

## Scope
- The v1 contracts in `packages/contracts/src/`: `ProtocolGuard`, `RecoveryModule`, `DovizirPaymaster`, `DovizirTankSwap`, `CostTreasury`, and the v1 hooks in `IouToken` and `ReservePool`. `InsuranceFund`, `FeeTreasury`, `NoteVault` and `PurchaseInsurance` are future work and are not deployed.
- The app's signing paths:
  - passkey accounts and device linking (`apps/spa/src/lib/embedded/`);
  - sponsored operations (`packages/sdk/src/sponsor.ts`);
  - join and desk-access signatures (`packages/sdk/src/members.ts`, `services/indexer/src/members.ts`).
- The live deployment listed in `packages/contracts/deployments/`.

## Rewards
**Dovizir has no capital and makes no monetary commitment for reports.** What we offer:
- public credit in the advisory and in `SECURITY-THANKS.md`, if you want it;
- a direct line to the maintainers.

If funding exists later, a paid bounty will be announced here. Until then, none is promised.

## Safe harbour
We won't pursue or support legal action against good-faith research that follows this policy, stays within scope, and avoids harm to users and their funds.
