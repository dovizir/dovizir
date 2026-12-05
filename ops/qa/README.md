# qa.dovizir.com — the demo stack

Runs on rewo as an **unprivileged user** (no sudo needed). The root-owned main
Caddy terminates TLS and routes:

| Public path | Port | Component |
|---|---|---|
| `/_rpc` | 8545 | `rpc-guard.mjs` → anvil on **8645** (private) |
| `/_indexer/*` | 4000 | indexer (Fastify + sqlite) |
| everything else | 3000 | user-level caddy serving `~/dovizir-qa/www` |

The qa chain is a **local anvil with its own chain id, 31337**. It is not a public
chain (production is Celo, 42220), and never shares a public chain's `deployments/` files. The chain is persisted
in `~/dovizir-qa/state/anvil.json` (`--state`, dumped every 30 s and on stop).

## Commands

```bash
ops/qa/deploy-local.sh --fresh   # wipe, deploy all contracts, seed the demo world
ops/qa/deploy-local.sh           # re-seed only (idempotent)
ops/qa/publish-spa.sh            # build the SPA for qa and publish additively
ops/qa/stack.sh status           # anvil guard indexer web
ops/qa/stack.sh restart indexer
```

A crontab `@reboot` entry runs `stack.sh start`. The September stack ran under
nohup and died with the next reboot.

## Why the RPC guard exists

Anvil exposes cheat methods (`anvil_reset`, `evm_increaseTime`, `anvil_setBalance`),
and its accounts are **unlocked**: #0 is the maintainer, #1 the demo sarraf.
Without the guard, anyone on the internet could wipe the demo mid-pitch, or act
as the maintainer through `eth_sendTransaction`. The guard passes only what a
real chain accepts from a stranger: reads and already-signed raw transactions
(`rpc-guard.test.mjs`). Operators and scripts use `127.0.0.1:8645` directly.

## State and secrets (`~/dovizir-qa`, never committed)

- `deployments/31337.{json,env}`: addresses, read by the indexer and the SPA build
- `secrets.env`: directory pepper and admin token, generated once
- `sarraf-profiles.json`: sponsor branding, served only while the sarraf is certified
- `logs/`: one log per component, plus `deploy.log`, `spa-build.log` and `boot.log`

## Demo world (seed.mjs)

- **صرافی گلستان** (anvil #1): certified after a time-warped 7-day backing average.
- **Offline-notes personas**: members, with insurance reserves funded.
- **Invite link**: `https://qa.dovizir.com/?sarraf=0x70997970C51812dc3A010C7d01b50e0d17dc79C8`
