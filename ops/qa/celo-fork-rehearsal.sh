#!/usr/bin/env bash
# celo-fork-rehearsal.sh — the production deploy, rehearsed against a LOCAL FORK
# of Celo mainnet: real Tether USDT, real EntryPoint v0.6 + Coinbase Smart Wallet
# factory, Celo's real fee market (200 gwei base fee) — nothing is sent to Celo.
#
#   1. anvil forks Celo (chain id 42220) on $PORT
#   2. DeployV1 deploys exactly as deploy-mainnet.sh would (Celo caps, Celo USDT)
#   3. the maintainer stakes + deposits; a sarraf deposits REAL USDT (taken from
#      the Legacy Mesh pool by impersonation — fork only) and is certified
#   4. verify-deployment.mjs, then our Alto bundler on the fork
#   5. e2e-aa.mjs: a ZERO-balance account's first op, sponsored by the paymaster
#
# The fork's addresses are throwaway: the deployment files are moved OUT of the
# repo at once (and the run refuses to start if a real deployments/42220.json exists).
#   ops/qa/celo-fork-rehearsal.sh            (needs anvil/cast/forge + an Alto install: ALTO_HOME, default ~/dovizir-qa/alto, read-only)
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="$REPO/packages/contracts"
# verify/v1-rc3-guard: never the live qa home. ops/qa/env.sh (sourced below)
# reads $QA_HOME/target and, on celo-sepolia, SOURCES $QA_HOME/celo-sepolia/keys.env
# (the testnet keys would replace the anvil dev keys), and it writes
# $QA_HOME/secrets.env and state dirs. So QA_HOME is a throwaway dir, the target
# is forced to anvil, and only Alto's install is used from ~/dovizir-qa (read-only).
ALTO_SRC="${ALTO_HOME:-$HOME/dovizir-qa/alto}"
[ -x "$ALTO_SRC/node_modules/.bin/alto" ] || { echo "no Alto at $ALTO_SRC (set ALTO_HOME)"; exit 1; }
QA_HOME="$(mktemp -d -t dovizir-celo-fork.XXXX)"; ln -s "$ALTO_SRC" "$QA_HOME/alto"
export QA_TARGET=anvil
export PATH="$PATH:$HOME/.foundry/bin"
PORT="${PORT:-8746}"; BPORT="${BPORT:-4338}"
FORK_URL="${FORK_URL:-https://forno.celo.org}"
RPC="http://127.0.0.1:$PORT"
OUT="${OUT:-$QA_HOME/celo-fork}"
mkdir -p "$OUT"
[ ! -e "$C/deployments/42220.json" ] || { echo "refusing: $C/deployments/42220.json exists (a REAL deployment?)"; exit 1; }

# anvil's public dev keys (from env.sh) — fork-only identities.
# shellcheck source=env.sh
source "$REPO/ops/qa/env.sh"
EXECUTOR_KEY="$BUNDLER_EXECUTOR_KEY"; UTILITY_KEY="$BUNDLER_UTILITY_KEY"
MAINTAINER=$(cast wallet address "$MAINTAINER_KEY"); SARRAF=$(cast wallet address "$SARRAF_KEY")
MESH=0xf10e161027410128e63e75d0200fb6d34b2db243   # holds real Celo USDT liquidity
USDT=0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e

cleanup() { [ -n "${ANVIL_PID:-}" ] && kill "$ANVIL_PID" 2>/dev/null || true; [ -n "${ALTO_PID:-}" ] && kill "$ALTO_PID" 2>/dev/null || true; }
trap cleanup EXIT

echo "== 1. fork Celo mainnet → $RPC"
anvil --fork-url "$FORK_URL" --port "$PORT" --silent > "$OUT/anvil.log" 2>&1 & ANVIL_PID=$!
for _ in $(seq 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
echo "   chain $(cast chain-id --rpc-url "$RPC"), block $(cast block-number --rpc-url "$RPC"), base fee $(cast to-unit "$(cast base-fee --rpc-url "$RPC")" gwei) gwei (anvil lets it decay on empty blocks; real Celo holds 200)"

echo "== 2. DeployV1 (production parameters for Celo)"
(cd "$C" && PRIVATE_KEY="$DEPLOYER_KEY" MAINTAINER="$MAINTAINER" BUSINESS_APPROVER="$SARRAF" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC" --broadcast --slow > "$OUT/deploy.log" 2>&1) || { tail -30 "$OUT/deploy.log"; exit 1; }
mv "$C/deployments/42220.json" "$OUT/42220.json"; mv "$C/deployments/42220.env" "$OUT/42220.env"
rm -rf "$C/broadcast/DeployV1.s.sol/42220"
dep() { jq -r ".$1" "$OUT/42220.json"; }
echo "   usdt $(dep usdt) · paymaster $(dep paymaster) · maxFeePerGas $(cast call "$(dep paymaster)" 'maxFeePerGas()(uint256)' --rpc-url "$RPC" | awk '{print $1/1e9}') gwei"

echo "== 3. maintainer stake + deposit (CELO); sarraf certified with REAL USDT"
PM=$(dep paymaster)
cast send "$PM" "addStake(uint32)" 86400 --value 100ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
cast send "$PM" "deposit()" --value 100ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
# The sarraf's own tank pays its members' gas. (anvil's public dev addresses
# carry EIP-7702 code on real Celo: clear the sarraf's on the fork first.)
cast rpc anvil_setCode "$(cast wallet address "$SARRAF_KEY")" 0x --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$(cast wallet address "$SARRAF_KEY")" 0x3635C9ADC5DEA00000 --rpc-url "$RPC" >/dev/null
cast send "$PM" "depositFor(address)" "$(cast wallet address "$SARRAF_KEY")" --value 500ether --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast rpc anvil_impersonateAccount "$MESH" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$MESH" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null
# FORK CHEAT: this sarraf is a plain dev key, which can never register recovery
# words, so it is written into IouToken.holdingExempt (storage slot 8) directly.
IOU=$(dep iouToken)
cast rpc anvil_setStorageAt "$IOU" "$(cast index address "$SARRAF" 8)" 0x0000000000000000000000000000000000000000000000000000000000000001 --rpc-url "$RPC" >/dev/null
[ "$(cast call "$IOU" 'holdingExempt(address)(bool)' "$SARRAF" --rpc-url "$RPC")" = true ] || { echo "exemption cheat failed (storage layout moved?)"; exit 1; }
cast send "$USDT" "transfer(address,uint256)" "$SARRAF" 50000000000 --from "$MESH" --unlocked --rpc-url "$RPC" >/dev/null
cast rpc anvil_stopImpersonatingAccount "$MESH" --rpc-url "$RPC" >/dev/null
POOL=$(dep reservePool); REG=$(dep sarrafRegistry)
cast send "$USDT" "approve(address,uint256)" "$POOL" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast send "$POOL" "deposit(uint256)" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast rpc evm_increaseTime 604801 --rpc-url "$RPC" >/dev/null; cast rpc evm_mine --rpc-url "$RPC" >/dev/null
# Rehearsal only: the sarraf's own key is the business approver.
cast send "$REG" "approveBusiness(address)" "$SARRAF" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast send "$REG" "evaluate()" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
echo "   sarraf $SARRAF certified: $(cast call "$REG" 'isCertified(address)(bool)' "$SARRAF" --rpc-url "$RPC") · backing $(cast call "$POOL" 'backingOf(address)(uint256)' "$SARRAF" --rpc-url "$RPC" | awk '{print $1/1e6}') USDT"

echo "== 4. verify the wiring"
RPC_URL="$RPC" node "$REPO/ops/prod/verify-deployment.mjs" "$OUT/42220.json" "$RPC" | tail -6

echo "== 5. our Alto bundler on the fork (:$BPORT)"
QA_HOME="$QA_HOME" ANVIL_RPC="$RPC" BUNDLER_UTILITY_KEY="$UTILITY_KEY" DEPLOYER_KEY="$DEPLOYER_KEY" \
  node "$REPO/ops/qa/alto-sims.mjs" > "$OUT/sims.log" 2>&1 || { tail -5 "$OUT/sims.log"; exit 1; }
"$QA_HOME/alto/node_modules/.bin/alto" --entrypoints 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789 \
  --rpc-url "$RPC" --port "$BPORT" --executor-private-keys "$EXECUTOR_KEY" --utility-private-key "$UTILITY_KEY" \
  --safe-mode false --min-entity-stake 0 --min-entity-unstake-delay 0 --block-time 1000 --log-level info \
  > "$OUT/alto.log" 2>&1 & ALTO_PID=$!
for _ in $(seq 60); do curl -sf -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_supportedEntryPoints","params":[]}' "http://127.0.0.1:$BPORT/rpc" >/dev/null && break; sleep 1; done

echo "== 6. a ZERO-balance account's first op, sponsored"
E2E_DEPLOYMENT="$OUT/42220.json" ANVIL_RPC="$RPC" SARRAF_KEY="$SARRAF_KEY" \
  "$REPO/services/indexer/node_modules/.bin/tsx" "$REPO/ops/qa/e2e-aa.mjs" "http://127.0.0.1:$BPORT/rpc"
