# Courier mode (v1.1): offline-signed notes, relayed later

Status: **built, behind `NEXT_PUBLIC_FEATURE_COURIER=1`, not deployed.** v1 is unchanged:
with the flag unset there are no courier routes, no home entry and no background loop.

This is the first offline mode from the offline-notes design: **the payer is offline, the
payee (or anyone) relays later.** Both-offline e-cash notes (NoteVault) remain out of scope.

## What was built

| Piece | Where |
|---|---|
| `CourierRelay` contract | `packages/contracts/src/CourierRelay.sol` |
| Paymaster courier policy | `packages/contracts/src/DovizirPaymaster.sol` (`_checkCourier`) |
| v1.1 deploy on a live v1 stack | `packages/contracts/script/DeployCourier.s.sol` (`runCourier()`) |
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
  creation owners. If it matches, the result is "the payer's own key". A key added later (a
  second phone or a recovery) cannot be tied to the account offline, so the result is
  `keyOnly`, shown as "a valid key; its link to the payer is confirmed when it settles".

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

The **payer's** app keeps an outbox. Every unsettled note it signed is subtracted from the
last-known balance snapshot, so the app never lets an honest user sign two notes over the same
money. Online, the payer can cancel an unsettled note.

### Caps at relay time

Caps are enforced where v1 enforces them: `ProtocolGuard.checkInflow` inside IouToken. **The
defined behaviour is that a relay which would put a non-sarraf payee over its $2k cap (summed
across tranches) reverts. Nothing moves, the nonce stays unused, and the note stays relayable
until it expires.** The payee sees "make room to settle it". There are no partial settlements,
because the amount is signed. Certified sarrafs are exempt, as in v1. The pause blocks relays.
The $100k sarraf cap is an issuance cap and is unaffected.

## Paymaster policy (the drain question)

The v1 paymaster's targets and caps are immutable. v1.1 therefore deploys a **new**
`DovizirPaymaster` with the same parameters, plus `courier = relay`. The relay can never be a
plain target; the constructor refuses it. A call to the relay is sponsored only if **all** of
these hold:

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
6. **Selectors.** Only `relay` and `cancelAuthorization` are sponsored. A cancel is sponsored
   only for one of the sender's own **unused** nonces.

Residual cost, by design:

- **A bad signature.** It is not checked in validation: calling the payer account's P-256
  verifier there would breach ERC-7562 and add about 300k verification gas.
- **Any relay that cannot settle**: a replay, the double-spend loser, a payee at its cap, a
  payer that has not opted in, a pause, or a cancel of a used nonce.

Each burns at most one op of the **sender's own** quota and its sarraf's. That is the same bound
as any other reverting member call; `test_fork_tamperedAmount_neverMovesFunds` and
`test_fork_doubleSpend_loserRevertsInExecution_bounded` show it. Validation makes no storage
reads for courier calls and does not use TIMESTAMP.

## Threat model

| Threat | Mitigation |
|---|---|
| A relayer/front-runner redirects funds or changes the amount | `to`, `amount` and `id` are signed; there is no recipient argument (unit, fuzz, invariant `tamperedNotesNeverSettle`) |
| Replay: same chain, other chain, other relay, IouToken domain | Single-use nonce; chainId and relay in the domain, recomputed if the chain forks; distinct domain and typehash from IouToken |
| A payer double-spends (two notes, or spends online) | Cannot be prevented offline. The second relay fails on insufficient balance, refused free in validation; the payee UI says a note is a **promise** until "Settled"; the payer's own app reserves pending notes |
| A payer cancels after handing over a note | The same risk as spending elsewhere; covered by the same "promise" warning |
| Malicious 6492 factory call from the operator contract | Pinned to the Coinbase factory; deploying a different account fails `account not deployed` |
| Signature malleability / high-s | EOA low-s and v ∈ {27,28} on-chain; passkey low-s offline (the account enforces it on-chain) |
| A forged binding (key not the payer's) | Offline: CREATE2 must reproduce `from` from the owners, else `keyOnly`. On-chain: the account's own 1271 decides |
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
  - a counterfactual payer is deployed by the relay (6492);
  - the double-spend loser moves nothing, and its cost is bounded by the op's caps and quota;
  - a tampered amount moves nothing;
  - **a note produced by the SPA's own TS signer and codec settles on-chain** (committed
    fixture `test/fixtures/courier-note.json`, regenerated by
    `COURIER_FIXTURE_OUT=1 npx vitest run src/lib/courier/fork-fixture`).
- **SPA** (vitest, `apps/spa/src/lib/courier/*.test.ts`). Codec round-trip and size; rejection of
  truncated, trailing and garbage input; challenge consistency; 6492 envelope; offline verify for
  passkey, keyOnly, EOA, tampering, high-s, wrong chain or relay, expiry; CREATE2 prediction
  against the live factory.
- **Indexer** (`services/indexer/test/courier.test.ts`).

Measured on the fork: a passkey relay costs roughly 0.35–0.4M call gas, plus about 0.26M when
the relay also deploys the account (6492). The app needs `callGasLimit` of about 0.95M at most,
under the 1M cap.

## Rollout

1. Run `DeployCourier.runCourier()` on Celo with the v1 `deployments/42220.json`. It writes
   `deployments/42220.courier.env`, which contains the relay, the new paymaster and the flag.
2. The maintainer runs `withdrawTo` on the v1 paymaster's deposit, then calls `deposit` +
   `addStake` on the new paymaster.
3. Point `NEXT_PUBLIC_PAYMASTER_ADDRESS` at the new paymaster and set
   `NEXT_PUBLIC_COURIER_RELAY_ADDRESS` and `NEXT_PUBLIC_FEATURE_COURIER=1`.

## Open questions

- Should a **third-party courier** (a member relaying for a non-member payee or a friend) ever
  be sponsored? Today it is not: the contract allows it, the paymaster does not.
- The offline binding for **linked devices**: cache other accounts' owner sets while online, so
  `keyOnly` can become "payer's own key"?
- Per-payer **offline exposure limits**. Today the only limits are the payer's balance and the
  payee's judgment; the insurance-underwritten caps from the offline-notes design are not built.
- A device-local cap on unsettled inbox value, with a warning when a payee accepts more than X
  in promises.
