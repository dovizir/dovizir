# Security Policy

## Status
Dovizir v1 is early software. **Nothing limits what a bug or a stolen account can cost.** In plain words:

- **No balance, sarraf or total limits by default.** Wallet balances, a sarraf's hawala (one per USDT it deposited) and the total held in the pooled reserve are all unlimited. The maintainer can set wallet and sarraf caps later in `ProtocolGuard`; the sarraf cap applies at `deposit()` (and migration), the wallet cap never blocks a deposit.
- **A certified sarraf can skip its own 24 h redeem wait through a member it controls:** deposit, give the hawala to that member, and the member redeems at once, at the usual 0.9%. The wait stops uncertified depositors completely (they cannot move their hawala), but for a certified sarraf it is a speed bump, not a guarantee: it can move the certification floor for a short time at the price of the fee.
- **The contracts are not audited.**
- **The pause lasts at most 72 hours** (then a 7-day cooldown) and **cannot fix a bug:** the contracts are immutable.
- **Tether can freeze the reserve** (the USDT held by the pool).
- Account-takeover protections (outflow limits, a delay for new recipients, stronger recovery) are not built yet.

## Reporting a vulnerability
- **Email:** security@dovizir.com. Include what you found, how to reproduce it, and the impact you expect.
- **Please don't** open a public issue, exploit a bug beyond what is needed to show it, or touch funds that aren't yours.
- **We aim to** acknowledge within 72 hours, agree a fix timeline with you, and publish the fix and an advisory once users are safe.

## Scope
- The v1 contracts in `packages/contracts/src/`: `ProtocolGuard`, `RecoveryModule`, `DovizirPaymaster`, `FeeTreasury`, and the v1 hooks in `IouToken` and `ReservePool`.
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
