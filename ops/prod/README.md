# Dovizir v1 — production runbook (Base mainnet)

Staging is the qa stack (`ops/qa/`, chain 31337 with Base's real ERC-4337
bytecode). Production uses the same contracts, app build and bundler, with the
real chain. These steps need the maintainer: keys, ETH and root access are not
available to automation.

## 0. What you need
| Item | Notes |
|---|---|
| Deployer wallet (Ledger or `cast wallet import deployer`) | ≥ 0.003 ETH on Base; used once |
| Maintainer wallet (Ledger / Safe) | owns caps, pause, paymaster funds, treasury payouts; ≠ deployer |
| Paid Base RPC with `debug_traceCall` | for Alto safe mode + the indexer |
| Bundler executor key (hot, on the server) | ~0.05 ETH; refilled by monitoring alerts |
| ETH for the paymaster | 0.05 stake + ~0.2 deposit to start (≈ 300k sponsored ops at Base fees) |

## 1. Deploy contracts
```bash
RPC_URL=https://<base-rpc> MAINTAINER=0x<maintainer> DEPLOYER="--ledger" \
ETHERSCAN_API_KEY=<basescan> ops/prod/deploy-mainnet.sh
```
The script runs preflight checks (EntryPoint, factory, Tether: 6 decimals; maintainer ≠ deployer; balance), a simulation against live state and a typed confirmation. It then broadcasts and runs `verify-deployment.mjs`. Afterwards, sign the two maintainer commands it prints (stake + deposit), re-run the verifier until **ALL CHECKS PASSED**, and commit `packages/contracts/deployments/8453.{json,env}`.

Rehearse the whole flow on Base Sepolia first (`RPC_URL` on 84532; set `USDT` to a test token).

## 2. Bundler (Alto) on the server
Use the same Alto as qa (`~/dovizir-qa/alto`), started like `ops/qa/stack.sh bundler` but with:
```
--entrypoints 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789 --rpc-url <base-rpc>
--executor-private-keys <executor> --utility-private-key <utility> --chain-type op-stack
--safe-mode true --port 4338
```
Keep the executor and utility keys in a mode-600 env file, never in the repo.

## 3. Indexer + app
- Indexer: `services/indexer` with `CHAIN_ID=8453 RPC_URL=<base-rpc> DEPLOYMENTS_DIR=packages/contracts/deployments DB_PATH=<data>/indexer.db`.
- App: `apps/spa` built with the `8453.env` values, plus:
  - `NEXT_PUBLIC_CHAIN_ID=8453`
  - `NEXT_PUBLIC_RPC_URL=<public read RPC>`
  - `NEXT_PUBLIC_BUNDLER_URL=https://dovizir.com/_bundler/rpc`
  - `NEXT_PUBLIC_INDEXER_URL=/_indexer`

  Do **not** set `NEXT_PUBLIC_DEV_CHAIN`. Publish additively, as `ops/qa/publish-spa.sh` does.
- Root Caddy (needs sudo) for `dovizir.com`: route `/_indexer/*` to the indexer and `/_bundler*` to Alto (with `handle_path`); serve the SPA for everything else. Copy `ops/qa/spa.Caddyfile`, including the `handle` block that keeps `try_files` from swallowing `/_bundler`.

## 4. Monitoring + backups (cron)
```
*/5 * * * * APP_URL=… INDEXER_URL=… BUNDLER_URL=… RPC_URL=… DEPLOYMENT=…/8453.json \
  EXECUTOR=0x… ALERT_WEBHOOK_URL=<slack/telegram relay> node ops/prod/health.mjs
17 3 * * * ops/prod/backup.sh <data>/indexer.db <backup-dir> 30
```
`health.mjs` alerts on any of:
- the app is down;
- the indexer lags by more than 50 blocks;
- the bundler isn't serving the EntryPoint;
- the paymaster deposit drops below 0.05 ETH;
- the executor drops below 0.02 ETH;
- the protocol is paused.

Copy backups off the box.

## 5. Launch checklist
- [ ] `verify-deployment.mjs` passes on 8453 with the paymaster staked and funded.
- [ ] A test sarraf goes through the product's own sign-up: deposit, then the 7-day average, then certified.
- [ ] A test customer gets through: join link → passkey → desk approval → cash-in at the counter → pay a shop by @handle → cash-out.
- [ ] Recovery is rehearsed on a throwaway account: initiate → 72 h → execute.
- [ ] The bug bounty is published, with scope: `packages/contracts/src/{ProtocolGuard,HandleRegistry,RecoveryModule,DovizirPaymaster,FeeTreasury}.sol`, the v1 hooks in `IouToken`/`ReservePool`, and the app's signing paths.
- [ ] Health alerts reach a human.
- [ ] Backups are copied off the box.
- [ ] The real sarraf is onboarded **through the app**, not a script.

## Known v1 limits (accepted)
- Recovery protects a **lost** device, not a stolen unlocked one.
- A sarraf topping up backing before certification pays its own gas (keep ~$1 of ETH in the desk account).
- An idle account's first bundle of the day may use up to 2× its daily op quota.
- A sybil can claim and release a handle, which retires it permanently.
