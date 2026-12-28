# Courier mode (v1.1): offline-signed notes, relayed later

Status: **built on `release/v1-rc1`, behind `NEXT_PUBLIC_FEATURE_COURIER=1`, not deployed.**
The contracts ship with v1 (the relay is deployed and wired into the one paymaster), and the
feature is off in the app: with the flag unset there are no courier routes, no home entry, no
background loop, and nothing ever asks a payer to opt in, so the relay holds no approvals.

This is the first offline mode from the offline-notes design: **the payer is offline, the
payee (or anyone) relays later.** Both-offline e-cash notes (NoteVault) remain out of scope.

## What was built

| Piece | Where |
|---|---|
| `CourierRelay` contract | `packages/contracts/src/CourierRelay.sol` |
| Paymaster courier policy | `packages/contracts/src/DovizirPaymaster.sol` (`_checkCourier`) |
| Deployed with v1 | `DeployV1.deploy` (relay + the one paymaster, `courier = relay`) |
| Add to a stack deployed before RC1 | `packages/contracts/script/DeployCourier.s.sol` (`runCourier()`) |
| Spendable balance everywhere | `apps/spa/src/lib/courier/reserve.ts`, applied in `useIouBalance` |
| Payee offline exposure limits | `apps/spa/src/lib/courier/limits.ts`, checked in `/courier/receive` |
| Typed data, flag, addresses | `packages/sdk/src/courier.ts`, ABI `packages/sdk/src/abi/CourierRelay.ts` |
| Note codec, offline verify, offline sign | `apps/spa/src/lib/courier/{codec,verify,sign}.ts` |
| IndexedDB inbox/outbox, settlement loop | `apps/spa/src/lib/courier/{store,relay,hooks,offline}.ts` |
| Screens | `/courier`, `/courier/pay`, `/courier/receive`, `/courier/n#<note>` |
| Strings | `v11courier` namespace, all 8 locales |
| Indexer | source `courierRelay`, `GET /courier/:addr` (`services/indexer/src/courier.ts`) |

### Why a relay contract, not a change to IouToken

v1 ships first and holds real balances; IouToken is immutable (and its interface is frozen).
Changing it for v1.1 would mean migrating every balance. Instead `CourierRelay` is an
ERC-1155 **operator** that a payer opts into once, online, with
`IouToken.setApprovalForAll(relay, true)` (sponsored: IouToken is a v1 paymaster target).
Opt-in also bounds the blast radius: a relay bug can only touch accounts that enabled
offline payments. IouToken's own `transferWithAuthorization` (EOA-only, `ecrecover`) is untouched.

### The note

EIP-712, domain `{name "Dovizir Courier", version "1", chainId, verifyingContract = relay}`:

```
CourierTransfer(address from,address to,uint256 id,uint256 amount,uint256 validAfter,uint256 validBefore,bytes32 nonce)
```

- `relay(a, signature)` is callable by **anyone**; the payee, amount and tranche are signed, and
  the call has no recipient argument, so front-running a relay can only deliver the same money
  to the same payee.
- `nonce`: random 32 bytes per note (no ordering, so many notes can be signed offline);
  single-use, consumed by a relay or by `cancelAuthorization(nonce)` (the payer, online).
- Window: `validAfter < now < validBefore`, and `validBefore - validAfter <= 30 days`. The app
  signs a 7-day note backdated 5 minutes for clock skew.
- Signatures: an EOA (65 bytes, low-s); a deployed smart account through ERC-1271 (Coinbase
  Smart Wallet passkeys); a not-yet-deployed account through ERC-6492. The 6492 factory call is
  made **only to the pinned Coinbase factory**. Without that pin, the 6492 path would be an
  arbitrary call from an approved operator. If the account already exists, the wrapper is
  ignored. In v1.1 opting in deploys the account, so on-chain the 6492 deploy path is a
  correctness feature. The app still always wraps a note with the creation owners, because
  that is what lets a payee bind the key to the payer **offline** (below).
- `preflight(a)` (view, **no TIMESTAMP**) says whether a relay would move money, clock and
  signature aside: `ok | nonceUsed | badParties | zeroAmount | badWindow | notOptedIn |
  insufficientBalance | walletCap`. The paymaster and the app both use it.

### Wire format (QR / link)

`https://<origin>/courier/n#<base64url>`. The note rides in the URL **fragment**, which is never
sent to a server. The format is binary (see `codec.ts`). A passkey note is about 420 bytes, not
the roughly 1.2 KB ABI blob, because:

- the WebAuthn challenge (43 chars) is elided and recomputed on decode, since it is the
  account's replay-safe hash of the note;
- the signer's public key is taken from the 6492 creation owners.

### Offline verification (payee's phone, no RPC)

The payee's phone checks the following:

- chain and relay are ours;
- the window;
- the signature: `ecrecover` for an EOA; for a passkey, WebCrypto P-256 over
  `authenticatorData ‖ sha256(clientDataJSON)`, with the type, challenge, UP and BE/BS flags and
  low-s checked as webauthn-sol does;
- the **binding**: CREATE2 with the Coinbase factory's `initCodeHash` predicts `from` from the
  creation owners. If it matches, the result is "the payer's own key".

**A note without that binding is not a verified note** (verify #87, finding 3). Any P-256 key
can produce a cryptographically valid note that names any account as `from`. Such a note always
fails on-chain, but offline it looked valid. A note whose key cannot be tied to `from` is
`keyOnly`, with `payer: "unproven"`. That covers a note with no creation data, a key added later
(second phone, recovery), and creation owners that do not derive `from`. The screens never give
it a green tick. The signature row shows a warning ("Payer not verified"), and the card and
inbox row carry an amber "Payer not verified: treat it as unknown until it shows Settled". It
is still kept and relayed, because settlement decides. The payee simply cannot count on it.

**Decision: unverified-payer offline, plus a live owner check when online. No owner-set
cache.** When the phone is online at scan time it calls `isOwnerPublicKey(x, y)` on the
payer's account:
- `true` upgrades `keyOnly` to "the payer's key (checked online)";
- `false` marks the note "Not the payer's key: it will not settle", and it is not saved.

The online check also catches a case CREATE2 cannot: a creation key the payer has since
removed (a lost phone). That key still derives the address offline, but the chain says no.

A cache of other accounts' owner sets would only cover payers the payee has seen before. It
would also go stale in exactly the dangerous direction: a removed key stays cached and keeps
verifying. That buys little offline coverage for a new failure mode.

It **never** proves the money exists. The screens say so.

### Settlement

A received note is verified, then kept in IndexedDB, but only if it pays this phone's account.
A background loop runs whenever the app is open and online (mount, `online` event, every 20 s).
It reads `stateOf` + `preflight` and, if ready, sends `relay` as the payee's own sponsored
userop. Statuses:

| Status | Meaning | Terminal |
|---|---|---|
| `pending` | not relayed yet / offline | no |
| `relaying` | relay in flight | no |
| `settled` | relayed: the money moved | yes |
| `doubleSpend` | the payer's tranche balance is short (spent elsewhere or signed twice); retried until expiry, because a top-up can still save it | no |
| `cap` | the payee would exceed its wallet cap; retried, settles once the payee makes room | no |
| `notOptedIn` | the payer has not enabled offline payments | no |
| `error` | pause, RPC or bundler problem, or a nonce race; retried. A used nonce is never assumed "settled", since it may be a cancel | no |
| `expired`, `canceled`, `invalid` | never pays | yes |

The **payer's** app keeps an outbox. Every unsettled, unexpired note it signed is **reserved**
(`reserve.ts`, verify #87, finding 4):
- **Online:** `useIouBalance` returns spendable balances, the chain's minus reservations per
  tranche. The home balance, send, pay, redeem and market screens therefore all spend from what
  is left. Home shows "X held for offline notes you signed".
- **Offline:** `/courier/pay` subtracts the same reservations from the last-known snapshot,
  which stores raw chain balances, so nothing is subtracted twice.

The app never lets an honest user spend promised money, online or off. A reservation ends when
the note settles, is cancelled (online), or expires. Until the outbox learns a note settled, the
money is briefly subtracted twice, which errs safe. With the flag off the reservation is always
empty and the courier store is never loaded.

### Offline exposure limits (payee protection)

A payee who accepts a note offline cannot see whether the money is there. Every unsettled note
is a risk: the payer may spend it elsewhere, sign it twice, or cancel. The payee's phone
therefore caps how much unsettled promise it accepts (`limits.ts`, pure and device-local). A
note over any limit is **refused**: it is not saved, the card says "Do not accept this note"
with the reason, and nothing is counted. The receive screen and the hub show the remaining
allowance, and the hub lists every unsettled note with its state and time to expiry.

**Money limits.** They are fractions of the ProtocolGuard wallet cap ($2k), by the payee's own
KYC tier (`KycRegistry.tierOf`):

| Tier | Per note | Unsettled from one payer | Unsettled from all payers (inbox cap) |
|---|---|---|---|
| 0, registration only (the default) | $50 (2.5%) | $100 (5%) | $200 (10%) |
| 1, ID checked | $200 (10%) | $400 (20%) | $800 (40%) |
| 2, shop | $400 (20%) | $600 (30%) | $1,000 (50%) |

- **Base.** The base is the payee's `walletCapOf`, when known, but never more than $2k. A lower
  cap scales the limits down. Raising one account's cap does not raise what it risks offline.
- **Unverified payer.** A note whose payer cannot be tied to its key offline (`keyOnly`, see
  above) is held to the tier-0 per-note limit ($50) at every tier.
- **Wallet-cap headroom.** The phone also refuses a note that would take the payee over its wallet
  cap. It works from the last-seen on-chain total plus the unsettled notes it holds, because
  such a note could never settle. A certified sarraf is exempt from this check, as on-chain, but
  keeps the money limits.
- **A payer who came up short.** If an earlier note from this payer is in `doubleSpend`, new notes
  from that payer are refused until that note settles or expires.
- **What counts as unsettled.** A received note counts if it is not settled, expired, cancelled
  or invalid, and its `validBefore` has not passed. `pending`, `relaying`, `doubleSpend`, `cap`,
  `notOptedIn` and `error` all count.
- **Re-opening a held note.** A note already in the inbox is not judged again.
- **Concurrency.** Checking and saving are serialized, so two notes opened at once cannot both
  squeeze under one limit.

**Time window.** These checks run before the money limits:
- **Stale.** A note signed more than **72 h** ago is refused, because the payer has had time to
  spend the money. The signing time is `validAfter` + the 5 min backdate.
- **Too close to expiry.** A note with less than **24 h** left is refused offline, because the
  payee needs time to get online. Online the limit is **15 min**, since the app settles at once
  and the bundler refuses relays within 120 s of expiry.
- **Not yet valid.** A note that only becomes valid more than 10 min from now is refused.

**Where the numbers come from.** When online, the app caches the tier, the wallet cap, the
certified flag and `totalBalanceOf` (`dovizir.courier.payee` in localStorage, scoped to the
account). The cache is refreshed every minute. A failed read never replaces a good value. A
phone that has never been online with its wallet uses tier 0 at the $2k base, with no headroom
check, and says so ("The lowest limits apply…").

**Limits.** The limits are local, not protocol rules. A payee could run another client, and the
relay accepts any valid note. They protect an honest payee from accepting more than it can
lose, and they hold even on a phone that is offline. The payee's clock is trusted for the time
window. A wrong clock shifts the window, but every note still settles, or not, by chain time.

**Strings.** The `v11courier.limits` strings are written carefully in en and fa. ar, tr, ur,
fa-AF, ckb and ps are drafts that **need native review**.

### Caps at relay time

Caps are enforced where v1 enforces them: `ProtocolGuard.checkInflow` inside IouToken. **The
defined behaviour is that a relay which would put a non-sarraf payee over its $2k cap (summed
across tranches) reverts. Nothing moves, the nonce stays unused, and the note stays relayable
until it expires.** The payee sees "make room to settle it". There are no partial settlements,
because the amount is signed. Certified sarrafs are exempt, as in v1. The pause blocks relays.
The $100k sarraf cap is an issuance cap and is unaffected.

## One paymaster

Courier relay is **one more call path of the single v1 paymaster**, not a second paymaster.
`DeployV1.deploy` deploys the `CourierRelay` and builds the paymaster with `courier = relay`
(`paymasterFor`, shared with `DeployCourier`). Why this over a separate courier paymaster:
- **One quota system.** Two live paymasters give every member two sets of daily quotas, which
  doubles the sybil and drain bound that the quotas exist to cap. Separate quotas would need a
  shared quota contract, which is a new state read in validation.
- **One deposit and one stake.** Nothing to rebalance, and no second balance to monitor or
  drain.
- **One reputation, and safe to share.** After verify #87 V1 the courier path reads calldata
  only. It has no third-party-mutable state that could get the shared paymaster throttled, which
  was the one argument for isolating it.
- **RC1 for free.** The veto budget per request, the 150k veto call gas, the opt-out handling
  and every later audit fix apply to courier traffic with no second code path. Courier is a
  branch inside the same `validatePaymasterUserOp`.

The cost: the relay's address is immutable in the v1 paymaster, so a relay v2 means a new
paymaster, exactly as any target change does today. Its exposure while the flag is off is nil.
Nobody has opted in, a relay call then reverts in execution inside the sender's quota, and the
relay holds nothing.

A stack deployed before RC1 (qa) has a paymaster without the relay. `DeployCourier` gives it a
relay and a **replacement** paymaster: the same contract and parameters. The old deposit is
withdrawn in full, so it never runs two paymasters.

**Who pays.** A courier op follows the same rule as every other member op: the tank of the
**sender** (the note's payee, or the payer cancelling its own note) pays. That is its sarraf's
tank, or its own if that covers the op. The payer's sarraf pays nothing for a note relayed by
another sarraf's member. A relay is not an account-security call, so the maintainer never pays for
one: with an empty tank it is refused (`Paymaster: tank empty`) and the note waits. A doomed relay
is charged to that tank, at most the sender's and its sarraf's daily quotas
(`CourierTank.t.sol`).

## Paymaster policy (the drain question)

The relay can never be a plain target; the constructor refuses it. A call to the relay is
sponsored only if **all** of these hold:

1. **v1 rules still hold.** The sender is a member or a certified sarraf, the gas and fee caps
   apply, and so do the per-sender and per-sarraf daily quotas, reserved in validation.
2. **Payee binding.** `relay` is sponsored only when `op.sender == note.to`. A member cannot
   spend our gas as a free courier service for other people's notes. Third-party couriers and
   non-member payees pay their own gas: the contract accepts them, the paymaster does not.
3. **Validation reads calldata only** (verify #87, V1). An earlier draft also required a member
   payer and ran `preflight` in validation. That state (the payer's approval and balance, the
   nonce, which anyone can consume by relaying the note directly, the payee's cap headroom, the
   payer's membership) can be changed by someone other than the op's sender after the op enters
   the mempool. The op then fails the bundler's second validation with AA33. Alto, in safe mode,
   charges that failure to the paymaster's reputation: one payer transaction flips every queued
   relay of its notes, so it can throttle and then ban the only paymaster. If the flip lands in
   the same block, it reverts the whole `handleOps` on-chain
   (`test_fork_verify_thirdPartyFlip_doesNotRevertTheBundle`). Validation therefore checks only
   the payee binding, the parties, a non-zero amount and a non-empty window of at most 30 days.
   Doomed relays revert in execution, inside the v1 quotas. The **app** runs `preflight` before
   it sends, so honest clients never send one.
5. **Time goes through the EntryPoint.** The note's window becomes the op's
   `validAfter = validAfter + 1` and `validUntil = validBefore - 1`, so expired or premature
   notes are dropped before inclusion. They are combined with the quota deferral and
   intersected across a batch. A statically empty window is refused outright.
6. **Selectors.** Only `relay` and `cancelAuthorization` are sponsored. A cancel's nonce is
   scoped to `msg.sender` by the relay; whether it is still unused is decided in execution
   (calldata-only validation).
7. **Its own call-gas cap.** An op that is exactly one `execute(relay, 0, relay(...))` is capped
   at `COURIER_CALL_GAS = 600_000` **instead of** `maxCallGasLimit`. A batch that contains a
   relay gets the **lower** of the two (verify #93: under RC1's 1M general cap, a one-element
   `executeBatch` otherwise lifted a relay to 1M). Every other op keeps the general cap. Measured on a Celo mainnet fork at the
   real 200 gwei base fee (`test_fork_measure_relayCallGas`, binary search for the smallest CGL
   that settles, worst of six notes because P-256 cost varies by signature):

   | Path | min CGL | app sends (+15%) | whole op | cost at 200 gwei |
   |---|---|---|---|---|
   | deployed passkey payer (production) | 414k–460k | ~530k | ~0.65M gas | ~0.13 CELO |
   | counterfactual payer, 6492 deploy | ~0.69M | ~0.79M | ~0.85M gas | ~0.17 CELO |

   600k fits the production path with about 13% over the worst padded sample, and works
   whether #84's 400k general cap lands or not. It is deliberately tight. A relay is the one
   sponsored call whose failure validation cannot rule out, so this cap times the quota is the
   residual cost. The 6492 path does not fit and is **not sponsored**: in production it never
   occurs, because the payer's opt-in op deploys the account. Such a note is still valid, and
   anyone can relay it unsponsored (`test_fork_counterfactualPayer_6492_unsponsoredButValid`).
   The app sends a relay alone, never batched with the recoverer opt-in, and gives it the
   courier cap read from the paymaster.

Residual cost, by design:

- **A bad signature.** It is not checked in validation: calling the payer account's P-256
  verifier there would breach ERC-7562 and add about 300k verification gas.
- **Any relay that cannot settle**: a replay, the double-spend loser, a payee at its cap, a
  payer that has not opted in, a pause, or a cancel of a used nonce.

Each burns at most one op of the **sender's own** quota and its sarraf's. A payer "account" can
be any contract, so a doomed relay can burn the whole call-gas cap in its ERC-1271 check
(`VerifyCourierRc1Test.test_verify93_gasBurningPayer_burnsTheCallGas`). The app never sends
one it can foresee: right before the sponsored op it dry-runs `relay()` with `eth_call`
(`simulateRelay`), which catches a bad signature and a pause that `preflight` cannot see. That is the same bound
as any other reverting member call; `test_fork_tamperedAmount_neverMovesFunds` and
`test_fork_doubleSpend_loserRevertsInExecution_bounded` show it. Validation makes no storage
reads for courier calls and does not use TIMESTAMP.

## Threat model

| Threat | Mitigation |
|---|---|
| A relayer/front-runner redirects funds or changes the amount | `to`, `amount` and `id` are signed; there is no recipient argument (unit, fuzz, invariant `tamperedNotesNeverSettle`) |
| Replay: same chain, other chain, other relay, IouToken domain | Single-use nonce; chainId and relay in the domain, recomputed if the chain forks; distinct domain and typehash from IouToken |
| A payer double-spends (two notes, or spends online) | Cannot be prevented offline. The second relay fails on insufficient balance and reverts in execution (the app's preflight keeps honest payees from sending it); the payee UI says a note is a **promise** until "Settled"; the payer's own app reserves pending notes from every balance it shows |
| A payer cancels after handing over a note | The same risk as spending elsewhere; covered by the same "promise" warning |
| Malicious 6492 factory call from the operator contract | Pinned to the Coinbase factory; deploying a different account fails `account not deployed` |
| Signature malleability / high-s | EOA low-s and v ∈ {27,28} on-chain; passkey low-s offline (the account enforces it on-chain) |
| A forged binding (any key naming any payer) | Offline: CREATE2 must reproduce `from` from the owners, else `keyOnly` = "payer not verified" (never a green tick); online: `isOwnerPublicKey` on the payer account (also catches removed keys). On-chain: the account's own 1271 decides |
| Gas drain via relays | Payee-only sponsorship, calldata-only validation (no third-party-mutable reads: reputation / bundle-revert safe), app-side preflight, EntryPoint time window, v1 quotas and caps (`CourierPaymaster.t.sol`, fork tests) |
| Exceeding wallet caps | Guard at relay time; invariant `walletCapsRespected` |
| Phishing note links | The note is in the fragment and only decoded locally; wrong chain or relay is shown as "can never settle here" |
| A lost or forgotten note relayed much later | Window at most 30 days (7 by default); the payer can cancel online |
| Relay bug drains all users | Opt-in operator: only accounts that enabled offline payments are exposed |

## Tests

- **Foundry unit tests** (`CourierRelay.t.sol`, `CourierPaymaster.t.sol`). Cover EOA, 1271 and
  6492 signatures, single-use nonces, cancel, windows, field-by-field tampering, chain and
  contract binding, IouToken-domain replay, double spend, caps (all tranches), sarraf exemption,
  pause, opt-in, and every paymaster refusal path. Fuzz tests: front-runner redirect, amount
  tampering, sponsorship bound to the note.
- **Invariants** (`Courier.invariant.t.sol`). A handler interleaves signing, honest and tampered
  relays, cancels, online double-spends, top-ups and time. The suite checks: a note settles at
  most once; tampered notes never settle; settlement equals the signature; cancelled notes never
  settle; conservation; wallet caps.
- **Celo mainnet fork** (`Courier.fork.t.sol`, `FOUNDRY_PROFILE=fork FORK_RPC=https://forno.celo.org`).
  Runs against the real EntryPoint v0.6 and Coinbase factory v1.1, with a P-256/WebAuthn
  passkey payer:
  - the opt-in userop deploys the account;
  - a passkey note is relayed by the payee through the v1.1 paymaster;
  - a counterfactual payer (6492) is refused sponsorship (over the courier cap) and still settles
    when relayed unsponsored;
  - the courier call-gas measurement;
  - the double-spend loser moves nothing, and its cost is bounded by the op's caps and quota;
  - a tampered amount moves nothing;
  - **a note produced by the SPA's own TS signer and codec settles on-chain** (committed
    fixture `test/fixtures/courier-note.json`, regenerated by
    `COURIER_FIXTURE_OUT=1 npx vitest run src/lib/courier/fork-fixture`).
- **SPA** (vitest, `apps/spa/src/lib/courier/*.test.ts`). Codec round-trip and size; rejection of
  truncated, trailing and garbage input; challenge consistency; 6492 envelope; offline verify for
  passkey, keyOnly (unproven payer, including a forger's key naming a victim), EOA, tampering,
  high-s, wrong chain or relay, expiry; the online owner check; reservations (per tranche, per
  account, expiry, settled/cancelled excluded); CREATE2 prediction against the live factory;
  offline exposure limits (`limits.test.ts`: every tier and limit at its boundary, unverified
  payers, wallet-cap headroom, sarraf exemption, short payers, the time window, re-opened notes,
  and the profile cache).
- **Indexer** (`services/indexer/test/courier.test.ts`).

Gas: see "Its own call-gas cap" above (`test_fork_measure_relayCallGas -vv` prints it).

## Rollout

**Fresh deploys (mainnet RC1):** nothing extra. `DeployV1` deploys the relay, wires it into the
paymaster, and writes `courierRelay` to `deployments/<id>.json` and
`NEXT_PUBLIC_COURIER_RELAY_ADDRESS` to `.env`. It writes the address only, never the flag.
`ops/prod/verify-deployment.mjs` checks four things:
- `Paymaster.courier` is the relay;
- the relay is not a plain target;
- `relay.iou` is the IouToken;
- the relay's 6492 factory is the Coinbase factory.

**A stack deployed before RC1 (qa):**
1. Run `DeployCourier.runCourier()`. It refuses a stack that already has a relay, and writes
   `deployments/<id>.courier.env` with the relay and replacement-paymaster **addresses only**.
2. Each sarraf takes its tank back from the old paymaster and fills one on the new. The
   maintainer withdraws its own balance from the old one, then calls `deposit` + `addStake` on the
   new one.
3. Point `NEXT_PUBLIC_PAYMASTER_ADDRESS` (app) and `PAYMASTER_ADDRESS` (indexer) at the new
   paymaster, and set `NEXT_PUBLIC_COURIER_RELAY_ADDRESS`.

**Turning it on:** `NEXT_PUBLIC_FEATURE_COURIER=1` is a separate, deliberate change to the app
env, made by hand once the paymaster is funded. No script writes it.

## Open questions

- Should a **third-party courier** (a member relaying for a non-member payee or a friend) ever
  be sponsored? Today it is not: the contract allows it, the paymaster does not.
- The offline binding for **linked devices**: today `keyOnly` is "payer not verified" offline,
  and is upgraded by a live owner check online. A cache of owner sets was considered and
  rejected (see Offline verification). A signed owner-set attestation inside the note would
  close the gap and is worth designing.
- **Offline exposure limits** are built for the payee, as device-local limits (see
  "Offline exposure limits"). Still open: the insurance-underwritten caps from the
  offline-notes design, and a payer-side tier signal in the note. The payee cannot see the
  payer's KYC tier offline.
