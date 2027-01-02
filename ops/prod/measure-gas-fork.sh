#!/usr/bin/env bash
# measure-gas-fork.sh — measure the real gas of every sponsored flow on a LOCAL
# FORK of Celo mainnet (nothing is sent to Celo; anvil's public dev keys only):
#   1. anvil --fork-url forno --celo --block-time 1 (--celo: Celo's precompiles,
#      incl. RIP-7212 P256VERIFY at 0x100, so passkey verification costs what it
#      costs on mainnet; block time 1 keeps the fork's clock moving)
#   2. DeployV1 with production Celo parameters; deployment kept out of the repo
#   3. maintainer stake + deposit; a sarraf deposits REAL USDT, is certified and fills its tank
#   4. Alto (0.0.21, ALTO_HOME read-only) on the fork
#   5. measure-gas.mjs: first op, pay, setRecoverer batch, cancel veto, leave, and a new
#      desk's USDT top-up and tank withdrawal through the real Uniswap pool
# Ports are private (refuses the qa ports). CONTRACTS_DIR may point at another
# checkout's packages/contracts (e.g. a branch exported with git archive).
#   ops/prod/measure-gas-fork.sh            → table on stdout, JSON in $T
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="${CONTRACTS_DIR:-$REPO/packages/contracts}"
export PATH="$PATH:$HOME/.foundry/bin"
FORK_URL="${FORK_URL:-https://forno.celo.org}"
APORT="${APORT:-18545}" BPORT="${BPORT:-14337}"
ALTO_HOME="${ALTO_HOME:-$HOME/dovizir-qa/alto}"
for p in $APORT $BPORT; do
  case $p in 3000|4000|4337|8545|8645) echo "refusing qa port $p"; exit 1;; esac
  ! ss -ltn "( sport = :$p )" | grep -q LISTEN || { echo "port $p busy"; exit 1; }
done
[ ! -e "$C/deployments/42220.json" ] || { echo "refusing: $C/deployments/42220.json exists (a REAL deployment?)"; exit 1; }
T="${MEASURE_DIR:-$(mktemp -d -t dovizir-gas.XXXX)}"; mkdir -p "$T"
RPC="http://127.0.0.1:$APORT"
# anvil's PUBLIC dev keys — fork-only identities (#0 deployer, #1 sarraf, #2 maintainer, #8/#9 Alto).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
SARRAF_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
MAINTAINER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
EXECUTOR_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97
UTILITY_KEY=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6
MAINTAINER=$(cast wallet address "$MAINTAINER_KEY"); SARRAF=$(cast wallet address "$SARRAF_KEY")
MESH=0xf10e161027410128e63e75d0200fb6d34b2db243   # holds real Celo USDT liquidity
USDT=0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e

cleanup() { set +e; [ -n "${ALTO_PID:-}" ] && kill "$ALTO_PID"; [ -n "${ANVIL_PID:-}" ] && kill "$ANVIL_PID"; echo "(logs in $T)"; }
trap cleanup EXIT

echo "== 1. fork Celo mainnet → $RPC (--celo, block time 1 s)"
anvil --fork-url "$FORK_URL" --port "$APORT" --celo --block-time 1 --silent > "$T/anvil.log" 2>&1 & ANVIL_PID=$!
for _ in $(seq 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
[ "$(cast chain-id --rpc-url "$RPC")" = 42220 ] || { echo "fork is not chain 42220"; exit 1; }

# anvil's public dev addresses carry code on real Celo (EIP-7702 delegations),
# which would break plain transactions and payouts: clear it on the FORK.
for k in "$DEPLOYER_KEY" "$SARRAF_KEY" "$MAINTAINER_KEY" "$EXECUTOR_KEY" "$UTILITY_KEY"; do
  cast rpc anvil_setCode "$(cast wallet address "$k")" 0x --rpc-url "$RPC" >/dev/null
done

echo "== 2. DeployV1 (production parameters for Celo) from $C"
(cd "$C" && PRIVATE_KEY="$DEPLOYER_KEY" MAINTAINER="$MAINTAINER" BUSINESS_APPROVER="$SARRAF" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC" --broadcast --slow > "$T/deploy.log" 2>&1) || { tail -30 "$T/deploy.log"; exit 1; }
mv "$C/deployments/42220.json" "$C/deployments/42220.env" "$T/"
rm -rf "$C/broadcast/DeployV1.s.sol/42220"
DEP="$T/42220.json"; dep() { jq -r ".$1" "$DEP"; }
PM=$(dep paymaster); POOL=$(dep reservePool); REG=$(dep sarrafRegistry)
echo "   tank swap = $(dep tankSwap)"
for f in maxPreVerificationGas maxVerificationGasLimit maxCallGasLimit maxCostPerOp sarrafOpsPerDay opsPerDay; do
  echo "   paymaster $f = $(cast call "$PM" "$f()(uint256)" --rpc-url "$RPC")"
done

echo "== 3. maintainer stake + deposit; sarraf certified with REAL USDT"
cast send "$PM" "addStake(uint32)" 86400 --value 100ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
cast send "$PM" "deposit()" --value 2000ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
cast rpc anvil_impersonateAccount "$MESH" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$MESH" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null
cast send "$USDT" "transfer(address,uint256)" "$SARRAF" 50000000000 --from "$MESH" --unlocked --rpc-url "$RPC" >/dev/null
# FORK CHEAT (as rehearse-fork.sh): this sarraf is a plain dev key, which can
# never register recovery words, so it is written into IouToken.holdingExempt
# (storage slot 8) directly.
IOU=$(dep iouToken)
cast rpc anvil_setStorageAt "$IOU" "$(cast index address "$SARRAF" 8)" 0x0000000000000000000000000000000000000000000000000000000000000001 --rpc-url "$RPC" >/dev/null
[ "$(cast call "$IOU" 'holdingExempt(address)(bool)' "$SARRAF" --rpc-url "$RPC")" = true ] || { echo "exemption cheat failed (storage layout moved?)"; exit 1; }
cast rpc anvil_stopImpersonatingAccount "$MESH" --rpc-url "$RPC" >/dev/null
cast send "$USDT" "approve(address,uint256)" "$POOL" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast send "$POOL" "deposit(uint256)" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast rpc evm_increaseTime 604801 --rpc-url "$RPC" >/dev/null; cast rpc evm_mine --rpc-url "$RPC" >/dev/null
# Rehearsal only: the sarraf's own key is the business approver.
cast send "$REG" "approveBusiness(address)" "$SARRAF" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast send "$REG" "evaluate()" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
[ "$(cast call "$REG" 'isCertified(address)(bool)' "$SARRAF" --rpc-url "$RPC")" = true ] || { echo "sarraf not certified"; exit 1; }
cast send "$PM" "depositFor(address)" "$SARRAF" --value 100ether --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null

echo "== 4. Alto on the fork (:$BPORT)"
QA_HOME="$(dirname "$ALTO_HOME")" ANVIL_RPC="$RPC" BUNDLER_UTILITY_KEY="$UTILITY_KEY" DEPLOYER_KEY="$DEPLOYER_KEY" \
  node "$REPO/ops/qa/alto-sims.mjs" > "$T/sims.log" 2>&1 || { tail -5 "$T/sims.log"; exit 1; }
"$ALTO_HOME/node_modules/.bin/alto" --entrypoints 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789 \
  --rpc-url "$RPC" --port "$BPORT" --executor-private-keys "$EXECUTOR_KEY" --utility-private-key "$UTILITY_KEY" \
  --safe-mode false --min-entity-stake 0 --min-entity-unstake-delay 0 --block-time 1000 --log-level info \
  > "$T/alto.log" 2>&1 & ALTO_PID=$!
for _ in $(seq 60); do curl -sf -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_supportedEntryPoints","params":[]}' "http://127.0.0.1:$BPORT/rpc" >/dev/null && break; sleep 1; done

echo "== 5. measure"
E2E_DEPLOYMENT="$DEP" ANVIL_RPC="$RPC" SARRAF_KEY="$SARRAF_KEY" OUT="$T/gas.json" USDT_HOLDER="$MESH" \
  "$REPO/services/indexer/node_modules/.bin/tsx" "$REPO/ops/prod/measure-gas.mjs" "http://127.0.0.1:$BPORT/rpc"
