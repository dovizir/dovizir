# Dovizir v1 — production runbook (Celo mainnet)

Production is **Celo mainnet (chain 42220)**:
- the backing token is Tether's own USDT on Celo (`0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e`, 6 decimals);
- Celo is on Tether's USDT0 Legacy Mesh, with a **direct route to Tron** at 0.03% plus about $8.50 per send (max about 35k USDT per send in 2026-12). Sarrafs use it to refill a USDT‑TRC20 float.

The ERC-4337 EntryPoint v0.6 and Coinbase Smart Wallet v1.1 are deployed on Celo at the same addresses as everywhere else, with byte-identical code.

Staging is the qa stack (`ops/qa/`). The whole go-live below (§1 and §2, in this order, with these very
scripts) is rehearsed by **`ops/prod/dress-rehearsal.sh`** on a local anvil fork of Celo mainnet: real Tether
USDT, Celo's 200 gwei base fee, throwaway prod dirs, private ports, anvil's public dev keys only. It ends with
the full browser e2e of every user flow and a backup/restore drill, and must print **DRESS REHEARSAL OK**
(about 15 minutes; `--quick` skips the browser e2e).
It refuses to run while `packages/contracts/deployments/42220.*` or `broadcast/DeployV1.s.sol/42220` exist: after the
real deploy, rehearse later releases in a separate clone without those files (never delete the originals). The real steps need the maintainer: keys, CELO and root
access are not available to automation.

## 0. What you need
| Item | Notes |
|---|---|
| Deployer wallet (Ledger or `cast wallet import deployer`) | hold about 15 CELO (the script refuses under 10); used once: about 37M gas, about 7.5 CELO at 200 gwei; forge's own estimate has 30% gas and twice the fee as headroom |
| Maintainer wallet (Ledger / Safe) | owns caps, pause, its own paymaster balance, the top-up swap, treasury payouts; ≠ deployer |
| Business approver wallet | approves checked businesses, which certification needs; ≠ maintainer, deployer and recovery signer ("Account recovery" below) |
| Paid Celo RPC | for Alto + the indexer (forno.celo.org works for reads; Alto runs unsafe mode, so `debug_traceCall` is not needed) |
| Bundler executor key (hot, on the server) | about 50 CELO; refilled when monitoring alerts |
| CELO for the paymaster | 100 stake + about 100 as the maintainer's own balance (`deposit()`). Sarrafs pay their members' gas from their own tanks ("Network fees" below) |

## 1. Deploy contracts
Check out the release commit and prepare it (also on the server, before section 2):
```bash
git submodule update --init          # forge-std; the deploy does not compile without it
pnpm install --frozen-lockfile       # builds better-sqlite3 for the indexer and backup.sh
(cd packages/notes && npm run build)
ops/prod/dress-rehearsal.sh          # on this exact commit: must print DRESS REHEARSAL OK
```
Then deploy:
```bash
# a FRESH shell: never one that sourced ops/qa/env.sh (it exports TWAB_WINDOW for Celo Sepolia)
RPC_URL=https://<celo-rpc> MAINTAINER=0x<maintainer> BUSINESS_APPROVER=0x<approver> DEPLOYER="--ledger" \
ETHERSCAN_API_KEY=<celoscan> ops/prod/deploy-mainnet.sh
```
The script runs preflight checks (EntryPoint, factory, Tether: 6 decimals; maintainer ≠ deployer; the business approver is a wallet of its own; balance), a simulation against live state and a typed confirmation (`DEPLOY 42220`). On mainnet it **refuses** to run while `PRIVATE_KEY` or any `DeployV1` parameter override (`TWAB_WINDOW`, `WALLET_CAP`, `SARRAF_CAP`, `MAX_FEE_PER_GAS`, …) is set in the environment: those are immutable once deployed. It then broadcasts, writes `deployments/42220.startblock` (the deploy block, where the indexer starts) and runs `verify-deployment.mjs` with the paymaster still unfunded.

Then, with the **maintainer** wallet, run the two commands it prints, verbatim (stake 100 CELO with a 1-day unstake delay, deposit 100 CELO), re-run
`RPC_URL=… node ops/prod/verify-deployment.mjs packages/contracts/deployments/42220.json` until it prints **ALL CHECKS PASSED**
(it also checks the 7-day backing window and the paymaster's fee caps against the live base fee), and commit
the public addresses (the directory is gitignored, hence `-f`):
```bash
git add -f packages/contracts/deployments/42220.{json,env,startblock}
```

The paymaster's fee caps are **immutable** and chosen per chain by `DeployV1`. On Celo: max fee 1,000 gwei (5× today's 200 gwei base fee), tip 1 gwei, at most 3 CELO prefund per op. If Celo governance ever raised the base fee above 1,000 gwei, a new paymaster would have to be deployed. The verifier checks the caps against the live base fee.

Rehearse first: `ops/prod/dress-rehearsal.sh` runs this very script on a fork (with a throwaway keystore as `DEPLOYER` and the confirmation piped in). Optionally rehearse on Celo Sepolia too (`RPC_URL` on 11142220; set `USDT` to a 6-dp test token).

### Network fees: each sarraf pays its members'
`DovizirPaymaster` keeps one CELO **tank** per sarraf inside its EntryPoint deposit. A member's op is charged to its
sarraf's tank at actual cost (reserved in validation, so a bundle cannot overdraw it); a member who moves is charged to
the new sarraf; a desk pays for its own ops, certified or not (so does any account whose own tank covers the op, even one a sarraf has added as a member). Anyone may `depositFor(sarraf)`; only the sarraf can
`withdraw` its tank. An empty tank means that sarraf's members cannot send free until it is filled; their money is safe.

The maintainer's own balance (`maintainerFund`, filled by `deposit()`, taken back by `withdrawTo`, never more than
itself) pays only: recovery vetoes (3 per request), and, when a sarraf's tank cannot, other account-security calls
(owner keys, recovery opt-in and opt-out, backup keys, leaving the sarraf, moving a balance off a decertified desk;
6 per account for good, 20 per day per group of a sarraf's members, `MemberRegistry.budgetOf`), and moves to another
sarraf (same limits). It also floats a top-up's gas until the swap settles, so **an empty maintainer balance stops USDT top-ups**.

**Top-up with USDT.** The desk signs one op that carries a token authorization (EIP-3009): the paymaster takes the
USDT in validation, swaps it in `postOp` through `DovizirTankSwap` (Uniswap v3 CELO/USDT 0.01% on Celo) and credits the
tank, at least the signed minimum. It works with no CELO, an empty tank and before certification. A failed swap returns
the USDT, less 0.50 if the tank cannot pay the gas; `withdrawUsdt(to)` collects those.

- **Replacing the swap** (the pool's liquidity moved): deploy a new `DovizirTankSwap` for the better pool, then
  `cast send <paymaster> "setTopUpSwap(address)" <new>` with the maintainer wallet. The paymaster checks each top-up's
  signed minimum itself, and the app never signs one below 97% of the 30-minute average price
  (`CostTreasury.priceRef`, which cannot be replaced), so a wrong swap cannot take a top-up for less. The app needs
  `NEXT_PUBLIC_COST_TREASURY_ADDRESS`: without it top-ups and "take back" are refused. `verify-deployment.mjs` checks the launch pool: update
  its address there.
- **ERC-7562.** Tether reads the clock while it checks the authorization, which strict public bundlers forbid in
  validation. Our Alto runs with those rules off; every other path keeps to them. Do not move to a strict bundler without
  redesigning the top-up. Because of it, `bundler-guard` admits a top-up only from a passkey owner and with at least
  2 minutes left on its authorization (the paymaster also returns that expiry as `validUntil`).
- **From Tron.** The desk's "Add from Tron" builds Tether's Legacy Mesh send (Tron `TFG4wBaDQ8sHWWP1ACeSGnoNR6RRzevLPt`
  to Celo `0xf10E161027410128E63E75D0200Fb6d34b2db243`) for the sarraf's own Tron wallet. The CSP allows
  `https://api.trongrid.io` for it. **Before announcing it, send a small real amount once** and see it arrive.

### Sealed payments
Members pay each other through `SealedPay` (`docs/design/sealed-pay.md`); the indexer opens each payment.
- **Key.** `ops/prod/env.sh` generates `SEAL_OPENER_KEY` once into `indexer-secrets.env`. It holds no money and can only deliver a payment to its sealed account or return it. Back it up with the other secrets.
- **Address.** Before the deploy, print the key's account and pass it on as `SEAL_OPENER`:
  `( set -a; . ~/.dovizir-prod/indexer-secrets.env; set +a; RPC_URL=… node ops/prod/seal-opener.mjs )`. If it was unset at deploy, members cannot pay each other until the maintainer calls `SealedPay.setOpener(address)`.
- **Check.** The indexer compares the two when it starts and while it runs. Its log says `[sealed-pay] on, opening from …`, or `[sealed-pay] OFF` with both addresses; until they match it hands out no seals.
- **Lost or stolen key.** Delete its line, source `env.sh` again, call `setOpener` with the new address and restart the indexer.

### Account recovery
- **Business approver.** `BUSINESS_APPROVER=0x… ops/prod/deploy-mainnet.sh` names the wallet that approves checked businesses (`SarrafRegistry.approveBusiness`): never the maintainer's, the deployer's or the recovery signer's. The deployment does not start without it on any public chain, and `verify-deployment.mjs` fails if it is unset, the maintainer or the deployer. The maintainer replaces a lost or stolen key with `setBusinessApprover(address)`. It can approve and withdraw approvals, nothing else.
- **Recovery signer.** `RECOVERY_SIGNER=0x… ops/prod/deploy-mainnet.sh` names the wallet that signs Dovizir's phone + email recoveries: a hardware wallet of its own, never the maintainer's or the deployer's, holding a little CELO. Unset, that recovery is off until the maintainer calls `RecoveryModule.setDovizirRecoverer(address)`; the same call replaces a lost or stolen key (its pending requests stop being executable).
- **Reviewing.** Open `/admin?tab=recovery` with that wallet. Check the person by some way other than the two codes (call them and have them read the 12-digit code on the new phone, and compare it with the queue), then sign; 7 days later press "Complete the recovery". `health.mjs` alerts on every `DovizirRecoveryInitiated`: one you did not sign means the key is stolen.
- **SMS and email.** There is no provider yet, so phone + email recovery is **not offered** in production (`/recovery/dovizir/config` says so). To add one, implement `CodeSender` in `services/indexer/src/code-sender.ts`, select it with `RECOVERY_CODE_SENDER`, and put its credentials in the secrets env. `RECOVERY_SENDS_PER_DAY` (default 500) caps the bill. The members of sarrafs that have never been certified have a budget of their own on top: a fifth of it for all of them together, a 25th per sarraf (so at most 600 messages a day by default). `RECOVERY_CODE_SENDER=dev` writes codes to a file and stops the indexer at startup on any chain but 31337 and Celo Sepolia.
- **Recovery words** need nothing from the server except the lookup of an account by its key (`/recovery/by-key`).

## 2. Go live: the hosting stack (after `deploy-mainnet.sh`)

> **Domain (decided 2026-12-19):** the app is served at **`https://app.dovizir.com`**
> (`PROD_ORIGIN`); `dovizir.com` stays the marketing landing site on Cloudflare Pages.
> The host is baked into the SPA bundle, so a change means setting `PROD_ORIGIN` in
> `~/.dovizir-prod/env` **before** step 4 and using the same host in step 6.

The whole sequence below is rehearsed by **`ops/prod/dress-rehearsal.sh`** (see the top). It serves
`Caddyfile.example` as `https://localhost:<port>` with `tls internal`, runs `health.mjs`, the full browser e2e
under the **default** rate limits below, and the §4 backup + restore. (`ops/prod/rehearse-fork.sh` is the older,
shorter smoke test: shortcut deploy, one sponsored first op.)

**The bundler in the rehearsal is production's, exactly.** `stack.sh` starts it, so the topology is the same:
`bundler-guard.mjs` on the public bundler port, Alto (patched by `alto-patch.mjs`) on the private one, and the flags
`stack.sh` passes with `env.sh`'s values (`ALTO_SAFE_MODE` included). The rehearsal sets no bundler flag of its own,
and it clears every `ALTO_*` variable it inherits, since Alto reads them as flags. Step 5b then checks the running Alto:
its argv must equal `stack.sh`'s flags literally, its `ALTO_*` env must be exactly the ones that `stack.sh` and `env.sh`
set, `alto-patch.mjs --check` must pass, the public port must be the guard, Alto must listen on loopback only, and
`/_bundler` must refuse `debug_*`. Until rc2, rehearsals forced `ALTO_SAFE_MODE=false` while production defaulted to
`true`, so they never tested the real config. A caller's `ALTO_HOME` is only copied, never patched in place.

What the rehearsal cannot reproduce. These are **not** bundler flags, and step 5b prints them with `!` on every run:
- the chain is an anvil fork of Celo mainnet. Its base fee is pinned to Celo's 200 gwei (anvil would decay it on empty
  blocks), and the 7-day and 72-hour waits are warped;
- the executor, utility, deployer and maintainer are anvil's public dev keys;
- the RPC is the local fork, so the paid RPC's rate limits and `eth_getLogs` range limit are not exercised. `health.mjs`
  pages logs at 5,000 blocks, which is forno's limit.

`ops/prod/reputation-repro.sh` with `PROD_TOPOLOGY=1` is the bundler release gate. It runs the same guard → private Alto
layout with `env.sh`'s safe mode and the patch, sends every attack through the guard, and exits 1 unless an honest op is
still sponsored and included afterwards. Its one difference from production is that Alto runs with
`--enable-debug-endpoints true --log-level info`, because the harness needs manual bundling and the reputation dump.
The harness reaches those endpoints on the private port only, and the guard refuses them on the public side.

Layout (separate from qa, so both run on one box; no sudo except step 6):

| What | Where |
|---|---|
| secrets (mode 700, never in the repo) | `~/.dovizir-prod/{env,executor.key,utility.key,indexer-secrets.env}` |
| state, logs, static root, deployments | `~/dovizir-prod/{state,logs,www,deployments}` |
| ports (127.0.0.1 only) | rpc proxy 8555 · indexer 4100 · web 3100 · bundler-guard 4437 → Alto 4438 (qa: 8545/4000/3000/4337) |

1. **Secrets.**
   ```bash
   install -d -m 700 ~/.dovizir-prod
   cat > ~/.dovizir-prod/env <<'ENV'      # chmod 600
   RPC_URL=https://<paid celo rpc, with key>     # Alto runs unsafe mode: debug_traceCall not needed
   PROD_ORIGIN=https://app.dovizir.com
   SARRAF_ADDRESSES=                       # comma-separated, may be empty
   ALERT_WEBHOOK_URL=https://...           # health.mjs POSTs {"text": ...} here (Slack-compatible)
   ENV
   # one line each: "<privkey> <address>" — create with `cast wallet new`, on the box
   $EDITOR ~/.dovizir-prod/executor.key ~/.dovizir-prod/utility.key
   chmod 600 ~/.dovizir-prod/*
   ```
   Fund the executor (about 50 CELO) and the utility (about 6 CELO: it deploys Alto's simulation contracts once, and
   `health.mjs` alerts when it holds less than 5).
   `stack.sh` refuses key files that are not mode 600/400 and hands the keys and the RPC to Alto via
   `ALTO_*` environment variables, never on the command line (argv is visible to every user through `ps`).
   `env.sh` generates `indexer-secrets.env` (directory pepper + admin token) on first run:
   **back it up off the box**; losing the pepper orphans the phone/email directory.
   **Web push (VAPID) keys** go into the same file: on its first start the indexer (`PUSH_SECRETS_FILE`, set by
   `stack.sh`) appends `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` there (mode 600) and reuses them on every later start;
   `VAPID_SUBJECT` is `PROD_ORIGIN`. Back them up with the pepper. Losing or rotating them is not dangerous (no funds,
   no data), but every browser's subscription stops working until the user turns "Notify me" on again. To rotate on
   purpose, delete the two lines and restart the indexer. Push is best effort (FCM may be filtered in Iran): without
   the file, `GET /push/key` answers 503, the toggle says notifications are unavailable, and nothing else changes. Sends go out from the indexer to the browser
   push services (`fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.notify.windows.com`, `*.push.apple.com`;
   override with `PUSH_ENDPOINT_HOSTS`), so the box needs outbound HTTPS to them; payloads are a type and an order id only.
   The "recovery started" alert has its own durable schedule in the indexer DB (`recovery_alerts`): an alert at once,
   then reminders at about 24h and 60h while the request is pending, retried after a push-service outage or a restart.
   It is best effort, **not** a full fix for the 72h recovery window: the out-of-band alert channel is still undecided.
2. **Deployment files.**
   ```bash
   mkdir -p ~/dovizir-prod/deployments
   cp packages/contracts/deployments/42220.{json,env,startblock} ~/dovizir-prod/deployments/   # startblock: written by deploy-mainnet.sh
   ```
3. **Alto.** `npm i --prefix ~/dovizir-prod/alto @pimlico/alto@0.0.21` (the version qa runs; or set `ALTO_HOME`).
   On real Celo, Alto deploys its simulation contracts itself with the utility key at first start (the fork rehearsal proves this at the real 200 gwei base fee).
   - `stack.sh start bundler` patches the install first (`ops/prod/alto-patch.mjs`, idempotent, 0.0.21 only) and refuses
     to start an unpatched Alto. As shipped, 0.0.21 puts every op that fails its second validation back in the mempool, and
     pops the cheapest first: in safe mode (the only mode that runs that validation, `mempool.js` `shouldSkip`) ten
     flipped ops starve the bundler for everyone. The patch is a guard for the day safe mode comes back.
     The patch also makes Alto **listen on 127.0.0.1**. 0.0.21 hard-codes `0.0.0.0` (`rpc/server.js`) and has no flag
     for it, so the "private" `:4438` was reachable from the network and anyone could go around `bundler-guard`. The rc2
     dress rehearsal found this: its step 5b checks that Alto is on loopback only.
     Each file it touches is pinned by sha256, as npm ships it and as patched: an edited, half-patched or tampered install
     is refused before anything is written (`node --test ops/prod/alto-patch.test.mjs`, with `ALTO_HOME=` for the real files).
   - Safe mode is **off** (`ALTO_SAFE_MODE=false`). 0.0.21's safe mode rejects every EntryPoint v0.6 op, and unsafe mode has
     no reputation manager, so nothing can get the paymaster throttled or banned. `ops/prod/bundler-guard.mjs` (the `guard`
     component, the public `:4437`; Alto itself listens on the private `:4438`) admits only Coinbase Smart Wallet senders,
     only DovizirPaymaster or self-paid ops, and only the app's methods. It replaces what safe mode did against strangers'
     entities. `node --test ops/prod/bundler-guard.test.mjs` covers it.
   - Every sponsored op carries its end time (`paymasterAndData` = the paymaster's address and 6 bytes; the app gives it
     five minutes), and the guard refuses one with less than 2 minutes left: an op that ends before its bundle lands
     reverts the whole bundle. Contracts, guard, app and indexer must be deployed together: the paymaster before this
     change refuses the new format, and this one refuses the old.
     - The CSW's code is fixed but its **owners** are not: an owner that is a contract is asked through ERC-1271, which is
       arbitrary code. So the signing owner must be a passkey (64 bytes) or an address whose plain 65-byte ECDSA signature
       recovers over the op's hash, checked by the guard (Solady tries ecrecover before ERC-1271, so that is final
       on-chain). Without this, a stranger's self-paid CSW with a timestamp-dependent ERC-1271 owner reverted 6 of 6 and
       11 of 11 of our bundles on a fork (about 0.056 CELO of executor gas each, nothing for the attacker).
     - An op whose `maxFeePerGas` is below the latest base fee is refused: the EntryPoint refunds the executor at the op's
       own price, so an op offering 0 cost its tank nothing and the executor everything.
     - `eip7702Auth` is refused, and the guard rate-limits every call before any upstream call: every bundler call costs
       Alto several paid-RPC calls, and `/_bundler` is outside `RPC_RATE_PER_MIN_GLOBAL`. rc4 replaced rc3's single
       global bucket (`BUNDLER_RATE_PER_MIN_GLOBAL`, which ~5 IPs could drain for every member; it is now ignored, with a
       warning) by three fair-shared lanes: see **Bundler and RPC rate limits** below, and size them to the plan. The
       per-IP limit is `BUNDLER_RATE_PER_MIN_IP` (1200/min, generous for CGNAT). The SPA Caddy
       re-sets `X-Forwarded-For` to 127.0.0.1, so the root Caddy passes the real peer as `X-Real-IP`
       (`header_up X-Real-IP {client_ip}` in `Caddyfile.example`, overwriting any client value), and the guard trusts
       that header only from a loopback peer. `/_rpc` did not have the problem (root Caddy → rpc-guard directly; Caddy
       replaces an untrusted client's `X-Forwarded-For`). If the host is proxied by Cloudflare, configure its ranges as
       `trusted_proxies`, or every client is a Cloudflare IP.
     - What no guard can stop: a THIRD tx that flips state between Alto's last simulation and the bundle, in the same block
       (an owner removing the signing key or draining a self-paid account, the op front-run straight to the EntryPoint, a
       sarraf removing a member). Each costs the attacker one tx and reverts one bundle; `health.mjs` alerts on it.
     - **rc3, what the guard does about it** (`ops/prod/bundler-book.mjs`, state in `$PROD_STATE/bundler-guard.json`,
       mode 0600, kept across restarts):
       - **per-sender penalty.** The guard follows every op it forwarded through Alto's in-memory status
         (`pimlico_getUserOperationStatus`, free). When one ends `failed` (its bundle reverted and Alto's re-check on the
         post-revert state dropped it; innocent ops of that bundle are resubmitted, so they are never looked at) or
         `rejected` (dropped by the bundle simulation), the guard re-validates it once with
         `EntryPoint.simulateValidation` (one paid `eth_call`, at most `BUNDLER_ATTRIBUTION_PER_MIN`, 60). Only a failure
         of the sender's OWN validation is penalised: `AA2x` (nonce used, prefund gone, account validation reverts) or a
         signature that no longer verifies. `AA10` (anyone can deploy a counterfactual account first), `AA3x`
         (DovizirPaymaster's verdict: a removed member, the sarraf's budget, a low deposit), an op that validates again
         (an Alto fault, executor out of gas, shutdown) and a failed check are never penalised. The sender's sends are
         then refused for `BUNDLER_PENALTY_LADDER_MIN` (10, 60, 1440 minutes; strikes are remembered 7 days, failures
         within a minute count once).
       - **in-flight cap:** at most `BUNDLER_MAX_INFLIGHT_PER_SENDER` (4) ops of one sender forwarded and not settled.
       - **executor circuit breaker:** `BUNDLER_BREAKER_REVERTS` (5) reverted bundles in `BUNDLER_BREAKER_WINDOW_MIN`
         (30) minutes, counted from the guard's own `failed` ops (their bundle tx's receipt, one read per tx) and from
         `health.mjs`'s state (`HEALTH_STATE`: the executor's own txs, read every 5 min). While open, only ops sponsored
         by DovizirPaymaster and ops from senders with an op included in the last 7 days are admitted; a first-time
         self-paid stranger is told to retry later. Pausing ALL sends was rejected: it would be a one-lever outage for
         every member, triggered by the same five reverts.
   - `ops/prod/reputation-repro.sh` reproduces all of this on a Celo fork with a real Alto (flipped validations, same-block
     flips, quota collisions, starvation, and since rc4 a `flood` of the guard from many client IPs). Re-run it
     (`PROD_TOPOLOGY=1`, the release gate) before changing the Alto version, the rate limits or turning safe mode on.

   #### Bundler and RPC rate limits (rc4)
   All limits run in memory, before any upstream call, so a refused flood costs no paid RPC (HTTP 429, `retry-after: 5`).
   The client is the real peer address (`X-Real-IP` from the root Caddy, trusted only from loopback; rpc-guard: Caddy's
   `X-Forwarded-For`). **Fairness key:** the client's /24 (IPv4) or /48 (IPv6), because an attacker's addresses cluster
   (one VPS range; one IPv6 /64 alone is 2^64 addresses).

   | Limit | Default | Protects against |
   |---|---|---|
   | `BUNDLER_RATE_PER_MIN_IP` (plain bucket per IP) | 1200/min | one host eating the guard's CPU; it is not what protects members |
   | `BUNDLER_RATE_PER_MIN_KNOWN`, the **known** lane: sponsored sends of senders with an op included in the last 7 days | 1200/min | first-time and junk sends crowding out members' payments |
   | `BUNDLER_RATE_PER_MIN_SEND`, the **send** lane: every other `eth_sendUserOperation` | 1200/min | free-to-make counterfactual senders spending the budget |
   | `BUNDLER_RATE_PER_MIN_READ`, the **read** lane: estimate, receipt, `getUserOperationByHash`, status, gas price, `supportedEntryPoints`, `chainId` | 3600/min | a receipt / estimate flood starving sends, and sends starving receipt polls |
   | `RPC_RATE_PER_MIN_IP` / `RPC_RATE_PER_MIN_GLOBAL` (rpc-guard `/_rpc`, the global one fair-shared the same way) | 1200 / 20000 per min | the same, for the paid RPC behind `/_rpc` |

   **How a lane shares its budget** (`makeFairLimiter`, `ops/qa/rpc-guard.mjs`). While the lane's bucket is at least half
   full, anyone is admitted (a lone client may use the whole lane). Below half, a subnet is admitted only within its fair
   share, `0.8 × lane / active subnets` (active = seen in the last minute), with 10 s of that share as its burst. All
   subnets together then refill at most 80% of the lane, so the bucket climbs back instead of emptying: **a subnet that
   uses less than its share is never refused**, however hard the others push. A member's payment is one estimate, one
   send and a few receipt polls, far under any share at these sizes. The lanes are separate budgets, so no kind of flood
   spends another lane's. rc3's failure (5 IPs at 1200/min drained the one 6000/min bucket and refused every member) is
   reproduced and fixed in `node --test ops/qa/rpc-guard.test.mjs` and, against a real Alto, in the repro's `flood`
   scenario (64 IPs of one /24, then 32 IPs spread over 32 /24s, all lanes flooded: the member is never refused).
   The same single-bucket starvation existed on `/_rpc` (17 IPs at the per-IP limit drained 20000/min); it is fair-shared
   the same way since rc4.

   **Still possible (residual):**
   - **Many subnets.** The guarantee holds while a client stays under `0.8 × lane / active subnets`. A botnet with more
     distinct /24s than that pushes every client, members included, down to about 1/active of the lane: degraded for
     everyone equally, never captured by a few. At the defaults a 1 Hz receipt poller is safe up to ~45 flooding /24s on
     the read lane, and a member paying every 10 s up to ~150 on the known lane. Fresh subnets each start with a full burst,
     so very large numbers of them (about lane/30 bursting at once) can also empty the bucket briefly.
   - **Sharing a subnet with the attacker** (the same /24, a carrier CGNAT, or a Cloudflare front without
     `trusted_proxies`): that subnet's share is split with the attacker.
   - **The known lane is not authenticated.** The guard does not verify passkey signatures (Alto does), so anyone can name
     a known member's address and land a junk op in the known lane. That costs the attacker nothing but buys only its own
     subnet's share of the lane. A lane keyed on a verified signature would close this; it is not built.
   - **Volumetric floods** (more requests than the box can parse) are below this layer: Caddy and the host, or a CDN.

   **Sizing to the RPC plan.** Rough paid-RPC cost per admitted call: estimate ~3–5, send ~4 (guard reads) + ~3 (Alto's
   simulation) + its share of the bundle, receipt / byHash ~1 (`eth_getLogs`), chainId / entry points / status ~0. So the
   worst sustained load on the plan is about `5 × READ + 7 × (KNOWN + SEND)` paid calls/minute through `/_bundler`, plus
   `RPC_RATE_PER_MIN_GLOBAL` through `/_rpc`, plus the indexer and health. Pick the lane sizes so that sum fits the
   plan's per-minute limit with headroom, then check the guarantee: a member needs ~1 send per payment (known lane) and
   ~1 estimate + ~5 receipt polls (read lane) within ~10 s. Raising a lane raises both the protected client count and the
   worst-case bill; it is the fairness, not the size, that keeps a few IPs from refusing everyone.
4. **Build + publish the SPA:** `ops/prod/publish-spa.sh`. It sets chain 42220, `NEXT_PUBLIC_DEV_CHAIN=0`,
   and the RPC, indexer and bundler as same-origin URLs under `PROD_ORIGIN` (`/_rpc`, `/_indexer`, `/_bundler/rpc`).
   It refuses to publish if the paid RPC's host appears in the bundle. The publish is additive.
5. **Start:** `ops/prod/stack.sh start` then `ops/prod/stack.sh status` (components `rpc bundler guard indexer web`;
   also `stop|restart [component]`, `rotate`).
   - **RPC proxy decision:** the app reads through `PROD_ORIGIN/_rpc`, i.e. `ops/qa/rpc-guard.mjs` (reads + signed raw
     transactions only) in front of the paid RPC, so the API key never ships in the bundle. The cost: anyone can spend the
     paid plan's quota through it, so (decided 2026-12-19) the proxy is rate-limited: `RPC_RATE_PER_MIN_IP`
     (default 1200, generous for carrier CGNAT), `RPC_RATE_PER_MIN_GLOBAL` (default 20000, fair-shared by client subnet
     since rc4; **size it to the plan**, see "Bundler and RPC rate limits") and
     `RPC_MAX_BATCH` (100), set in `ops/prod/env.sh` and overridable in `~/.dovizir-prod/env`. Over the limit → HTTP 429.
6. **Root Caddy (sudo):** install `ops/prod/Caddyfile.example` as described at its top, then
   `sudo caddy validate … && sudo systemctl reload caddy`, and point DNS for the host at the box. The block sets a CSP
   (`default-src 'self'`, all calls same-origin, no inline script, `frame-ancestors 'none'`), HSTS, `X-Frame-Options DENY`,
   `nosniff`, `Referrer-Policy no-referrer`, and a `Permissions-Policy` allowing only camera (QR scan) and passkeys.
   The bundle mentions many third-party hosts (library dead code: wagmi/WalletConnect chain metadata); none is called at runtime
   while `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` is unset. Setting it, or adding any third-party host, needs a CSP change.
   Web push needs **no CSP change** (checked): the service worker pulls `/push-sw.js` with `importScripts` (same origin,
   `script-src`/`worker-src 'self'`), the toggle calls `/_indexer/push/*` (`connect-src 'self'`), and the push messages
   arrive through the browser's own push channel and are sent server-side, which CSP does not govern. Notifications
   are not a `Permissions-Policy` feature, so that header stays as is.
   HSTS is sent with `includeSubDomains` (decided 2026-12-19): every `*.app.dovizir.com` must be HTTPS (no preload is requested).
7. **Check from outside:** open `PROD_ORIGIN`, then run `health.mjs` once by hand (command below); all lines must say `ok`.
8. **Cron** (`crontab -e` as the service user; not installed by any script):
   ```
   SHELL=/bin/bash
   R=/home/dovizir/dovizir
   @reboot   $R/ops/prod/stack.sh start >> $HOME/dovizir-prod/logs/cron.log 2>&1
   */5 * * * * cd $R && . ops/prod/env.sh && APP_URL=$PROD_ORIGIN/ INDEXER_URL=$PROD_ORIGIN/_indexer BUNDLER_URL=$PROD_ORIGIN/_bundler/rpc DEPLOYMENT=$PROD_DEPLOYMENTS/42220.json EXECUTOR=$(prod_key_address executor) UTILITY=$(prod_key_address utility) node ops/prod/health.mjs >> $PROD_LOGS/health.log 2>&1
   17 3 * * * $R/ops/prod/backup.sh $HOME/dovizir-prod/state/indexer-42220.db $HOME/dovizir-prod/backups 30 $HOME/dovizir-prod/sarraf-profiles.json $HOME/dovizir-prod/sarraf-logos >> $HOME/dovizir-prod/logs/backup.log 2>&1
   7 * * * * $R/ops/prod/stack.sh rotate >> $HOME/dovizir-prod/logs/cron.log 2>&1
   ```
   (`ALERT_WEBHOOK_URL` and `RPC_URL` come from `~/.dovizir-prod/env` via `env.sh`.) `stack.sh` rotates any log over
   `LOG_MAX_MB` (50) by copy-and-truncate and keeps `LOG_KEEP` (5) gzipped generations, at every start and hourly from cron.

### The deposit charge

Every deposit pays the deposit charge: 0.1%, never above 0.3% (design:
`docs/design/issuance-fee.md`). Lowering applies at once; a raise applies after 30 days:

```sh
cast send $PROTOCOL_GUARD "lowerIssuanceFee(uint256)" <bps> --rpc-url $RPC_URL <maintainer signer>
cast send $PROTOCOL_GUARD "raiseIssuanceFee(uint256)" <bps> --rpc-url $RPC_URL <maintainer signer>
```

The charges sit in the `CostTreasury`. Amounts are USDT base units (6 decimals):

```sh
# running costs: file a claim with its document (or use /admin). Certified desks
# see it for 7 days (voting is off until `enableVoting`); then anyone pays approved claims to the maintainer
cast send $COST_TREASURY "fileClaim(uint256,bytes32,string,string)" <amount> $(cast keccak < invoice.pdf) "<https link>" "<note>" --rpc-url $RPC_URL <maintainer signer>
cast send $COST_TREASURY "payClaims()" --rpc-url $RPC_URL <any signer>
# the charity list (applies after 30 days); shares are in basis points and add to 10000
cast send $COST_TREASURY "proposeCharities(address[],uint16[],string[])" "[<a>,<b>]" "[5000,5000]" '["A","B"]' --rpc-url $RPC_URL <governor signer>
cast send $COST_TREASURY "distribute()" --rpc-url $RPC_URL <any signer>          # everything above a year of costs
cast send $COST_TREASURY "refill(address)" <sarraf> --rpc-url $RPC_URL <any signer>  # if a desk's refill did not run
```

## 3. What monitoring alerts on
`health.mjs` alerts on any of:
- the app is down;
- the indexer lags by more than `MAX_LAG` (50) blocks;
- the bundler isn't serving the EntryPoint;
- the maintainer's own paymaster balance drops below 20 CELO, or below `MIN_PAYMASTER_DAYS` (7) days of what the
  maintainer pays at the current rate (the faster of the 7-day average and the last 24h);
- a certified desk's tank drops below `MIN_TANK` (1 CELO): one notice each time; or the deposit falls below the tanks
  plus the maintainer's balance (must never happen);
- the executor drops below 20 CELO, or the utility wallet below 5 CELO;
- **reverted bundles:** more than `MAX_REVERTED_BUNDLES` (2) of the executor's `handleOps` txs reverted in the last
  `REVERT_WINDOW_BLOCKS` (3600, about 1h). A reverted bundle leaves no EntryPoint log, so `health.mjs` compares the
  executor's nonce with its landed bundles (`BeforeExecution` logs in 5,000-block pages). Only when the two disagree
  does it read the blocks since the last run, at most `REVERT_SCAN_MAX_BLOCKS` (1200), to find and price the reverted
  txs. A longer gap counts as "unverified" and alerts too. This is the same-block validation-flip grief from
  `reputation-repro.sh`: unsafe mode cannot get the paymaster banned for it, but every round costs the executor gas;
- **executor burn:** the executor balance covers fewer than `MIN_EXECUTOR_DAYS` (3) days at its own burn rate. Burn
  counts only balance drops between runs, so top-ups and refills are ignored, and it is the faster of the 7-day average
  and the last 24h. Alto pays each landed bundle back to the executor, so a steady burn means reverted bundles or
  underpriced gas;
- **executor fast burn** (rc3): the executor balance dropped by more than `EXECUTOR_FAST_BURN` (2 CELO) within
  `EXECUTOR_FAST_BURN_WINDOW_MIN` (60) minutes (both in `env.sh`). The days-of-burn rule above only fires after about
  25% of the balance is gone in 24h; a reverted bundle costs about 0.056 CELO at 200 gwei, so 2 CELO/h is about 35;
- the protocol is paused.

rc3: the reverted-bundle scan no longer reads every bundler's `handleOps` one by one. Only non-empty bundles
(`BeforeExecution` plus a `UserOperationEvent` in the same tx, from one `getLogs`) are candidates, so anyone's empty
`handleOps([])` costs nothing; lookups run 8 at a time, stop once the executor's nonce is explained and stop after 200 a
run, after which the bounded block scan reads only the executor's own txs.

It also sends a **one-shot notice** (once each; the alerted keys live in `$PROD_LOGS/health-state.json`, next to
`health.log`) for: every new pending passkey recovery (`RecoveryInitiated`: the member has 72h to veto, and may not
notice a malicious sarraf), every announced redeem-fee raise, every CostTreasury cost claim and payment,
charity list or swap change and announced charge raise, every pause, and every certified desk
whose hawala average drops below the exit line (see "Decertifying a drained desk"). The maintainer's
`/admin` → **Operations** tab shows the same things live (indexer `GET /admin/ops`, maintainer read session).
`node --test ops/prod/health.test.mjs` covers the notice, burn-rate, reverted-bundle and executor-burn rules.

### The certification minimum (maintainer)
5,000 USDT of a desk's own hawala, averaged over 7 days. Change it on `/admin` or with
`SarrafRegistry.setFloor(amount)` (6 decimals), between 1,000 and 50,000 USDT. A lowering applies at once. A rise
reaches new desks after 30 days and certified desks after 60; to drop an announced rise, set the current minimum
(`certifiedFloor()`) again.

### Decertifying a drained desk (maintainer)
`SarrafRegistry.evaluateFor(desk)` is **maintainer-only** (the `ProtocolGuard` maintainer). A desk's own
`evaluate()` is unchanged. Call it when a **certified** desk's hawala has shrunk and it is not evaluating
itself: it (and its customers) redeemed it away (and with it keeps the exemption from any wallet cap, and the paymaster
budget of a certified desk), or it is abandoned. It applies only the on-chain rule (7-day average below
`exitThreshold()`), so it is not a fraud lever; for that, set a cap on the desk or pause. A desk below that line
already cannot add members, hand out hawala or start a recovery. Three low evaluations, at least 24h apart, decertify:

```bash
REG=$(jq -r .sarrafRegistry packages/contracts/deployments/42220.json); DESK=0x<desk>
cast call $REG "isCertified(address)(bool)" $DESK --rpc-url $RPC_URL
cast call $REG "twabOf(address)(uint256)" $DESK --rpc-url $RPC_URL        # USDT, 6 decimals
cast call $REG "exitThreshold()(uint256)" --rpc-url $RPC_URL              # low if the average is below this
cast send $REG "evaluateFor(address)" $DESK --rpc-url $RPC_URL --ledger   # or --account maintainer (keystore)
cast call $REG "lowStreak(address)(uint8)" $DESK --rpc-url $RPC_URL       # 1, 2; the third call decertifies (0)
```
Never pass a raw private key. If the maintainer is a Safe, send the same call from the Safe.

`health.mjs` watches this: a certified desk whose average is below `exitThreshold()` sends a `LOW BACKING` notice
to the webhook, **once** per episode (again only after the desk recovered and fell again). Nothing repeats it, so
plan the second and third call yourself, 24h apart. The `desk backing` line in `health.log` shows the current count.

**Suspending a desk** (`/admin`, or `SarrafRegistry.suspend(desk, reason)`): applies 7 days after the announcement;
`unsuspend(desk)` cancels or lifts it at once. The reason is public and permanent: no names or personal data in it.

## 4. Backups

**Handles live only in the indexer database** (and the phone/email hashes). They are not on chain, so a resync cannot
rebuild them: never delete `indexer-<chain>.db` to "reindex". `backup.sh` carries them with everything else; restore
the **newest** backup. A backup older than a handle's release or revocation brings that handle back to its old owner
and forgets its retirement, so after restoring, redo the revocations made since the backup. Handles claimed since the
backup are free again and must be claimed again; payers who paid them are warned if a handle now names another account.

**If the indexer is down:** balances still show (read from chain) and nothing moves by itself. Nobody can be paid by
@handle, phone, email or code, claim a handle, or see names in their history (there is no address fallback for
members, on purpose). Cash-in/out orders and joining also need the indexer. Recovery and adding a device do not:
they use the account address from Security, Advanced, or the desk's Recovery page.

`backup.sh` (cron above) takes a consistent online copy of the indexer DB daily (`indexer-<ts>.db.gz`), plus the
sarraf branding, which is **not** in the DB: the profile store `sarraf-profiles.json` and the `sarraf-logos/` dir
(`files-<ts>.tar.gz`). Copy `~/dovizir-prod/backups` **and** `~/.dovizir-prod/indexer-secrets.env` (pepper, admin token, VAPID keys) off the box. The
chain is the source of truth for balances; the DB holds rates, ramp orders and their receipts. Waiting join requests (with the names typed in them) are left out of the copy.

Restore (rehearsed by the dress rehearsal: a second indexer on the restored copy serves identical state):
```bash
ops/prod/stack.sh stop indexer
# The stopped indexer leaves its write-ahead log (-wal, -shm); SQLite would replay it over the restored file.
# Unpack first: with a wrong <ts> the old database and its log stay as they are.
gunzip -c ~/dovizir-prod/backups/indexer-<ts>.db.gz > ~/dovizir-prod/state/indexer-42220.db.new &&
  rm -f ~/dovizir-prod/state/indexer-42220.db-wal ~/dovizir-prod/state/indexer-42220.db-shm &&
  mv ~/dovizir-prod/state/indexer-42220.db.new ~/dovizir-prod/state/indexer-42220.db
tar -xzf ~/dovizir-prod/backups/files-<ts>.tar.gz -C ~/dovizir-prod
ops/prod/stack.sh start indexer        # needs the SAME indexer-secrets.env (the pepper)
```

## 5. Launch checklist
- [ ] `ops/prod/dress-rehearsal.sh` ends with **DRESS REHEARSAL OK** on the exact commit being deployed.
- [ ] The contracts were deployed from a **fresh shell** (section 1).
- [ ] `packages/contracts/deployments/42220.{json,env,startblock}` are committed (`git add -f`) and copied to `~/dovizir-prod/deployments/`.
- [ ] Any RPC key that was ever exposed is **rotated**: pasted anywhere, or used behind a bundler guard older than this release (its replies and `bundler.log` could carry the full URL). Old logs holding it are deleted.
- [ ] The root Caddy sets `X-Real-IP {client_ip}` as in `Caddyfile.example`; without it every client shares one per-IP limit. Behind a CDN, set `trusted_proxies`.
- [ ] The cron lines of section 2 step 8 are installed, the daily **backup** included, and `~/dovizir-prod/backups` gets a first file.
- [ ] DNS for `app.dovizir.com` points at the box.
- [ ] `RPC_RATE_PER_MIN_GLOBAL` and `BUNDLER_RATE_PER_MIN_KNOWN` / `_SEND` / `_READ` are sized to the paid RPC plan
      ("Bundler and RPC rate limits"), and no stale `BUNDLER_RATE_PER_MIN_GLOBAL` is left in `~/.dovizir-prod/env`.
- [ ] `verify-deployment.mjs` passes on 42220 with the paymaster staked and funded.
- [ ] A test sarraf goes through the product's own sign-up: deposit, then the 7-day average, then certified.
- [ ] A test customer gets through: join link → passkey → desk approval → cash-in at the counter → pay a shop by @handle → cash-out.
- [ ] Recovery is rehearsed on a throwaway account: initiate → 72 h → execute.
- [ ] The responsible-disclosure policy is live (`SECURITY.md`, `/.well-known/security.txt`) and `security@dovizir.com` actually reaches a human. Set it up with Cloudflare Email Routing; test it with a real email. **No paid bounty:** Dovizir has no capital to commit.
- [ ] Free static analysis is clean or triaged: Slither and Aderyn on `packages/contracts/src`.
- [ ] Launch exposure: there is **no per-wallet and no per-sarraf limit** at deployment (a sarraf can issue as much as it backs), and outflow limits, a new-recipient delay and stronger recovery are not built yet. There is no total limit either (`deposit()` is never capped), the contracts are unaudited and immutable (the 72 h pause cannot fix them), and Tether can freeze the reserve. Consider whether to launch with caps (for example a $10k sarraf cap, set in `/admin`; it can be set or changed at any time). To remove a default cap again, send `setDefaultWalletCap` / `setDefaultSarrafCap` with `$(cast max-uint)` from the maintainer wallet.
- [ ] Health alerts reach a human.
- [ ] Backups are copied off the box.
- [ ] The real sarraf is onboarded **through the app**, not a script.

## The form for people whose sarraf does not use Dovizir
`/ask` (`$PROD_ORIGIN/ask`; videos name it, so it must not change) takes a city, a sarraf's name and two optional
contacts. The maintainer reads the list on `/admin?tab=requests`, marks an entry as contacted or deletes it.
Each entry says whether the sarraf may be told who asked: only if the visitor ticked the box, otherwise never.
- **Stored** encrypted under `SARRAF_REQUEST_KEY` (`env.sh` generates it in `indexer-secrets.env`). Without the key the
  form refuses submissions. If the key is lost, the stored entries cannot be read, only deleted.
- **Deleted** 90 days after they are sent: at indexer start, hourly, and before each read.
- **Never back up** its own database file, `sarraf-requests.db` next to the indexer database (or `SARRAF_REQUESTS_DB`).
  `backup.sh` does not touch it: a backup would keep entries past the 90 days the form promises.
- The rate limit is per client IP (10 at once, then 10 an hour; 500 a day for everyone), kept in memory as a keyed hash.

## Donor page (off by default)
`/support` takes pledges (not payments) from people who would help if the deposit charge does not cover costs.
Turn it on only after the charity registration is real, because the page says it is, and after the fee and treasury
rules it describes are deployed. Both are needed: `FEATURE_DONOR_PLEDGES=1` for the indexer and
`NEXT_PUBLIC_FEATURE_DONOR_PLEDGES=1` when building the app. Names and emails sit in the indexer database (so in its
backups) and are shown only on `/admin?tab=pledges` to the maintainer, who can delete them.

## Tron payouts (v1: manual, no bot)
Many customers hold USDT‑TRC20. In v1 the sarraf pays Tron payouts by hand from their own Tron wallet; there is no hot-key bot, a security decision. The sarraf refills that Tron float in bulk by redeeming hawala they hold (less the redeem fee) and sending the USDT through the Legacy Mesh:
- 0.03% + about $8.50 per send;
- one weekly refill of about $20k costs about 0.07%;
- each payout then costs only Tron energy, about $0.65–4.

Tether freezes Iran-linked Tron addresses, so keep the float small.

## Known v1 limits (accepted)
- Recovery protects a **lost** device, not a stolen unlocked one.
- **A desk needs USDT, not CELO.** Its first act is "Add from my USDT" (from 2 USDT), which deploys the account and fills
  its tank in one op; the deposit, and everything after, runs from the tank, certified or not.
- A member of a sarraf with an empty tank can still veto a recovery and manage its keys (bounded, above), but cannot pay
  until the tank is filled. A certified sarraf with an empty tank and sybil members can draw at most the per-sarraf
  security budget from the maintainer per day.
- An idle account's first bundle of the day may use up to 2× its daily op quota.
- A sybil can claim and release a handle, which retires it permanently.
