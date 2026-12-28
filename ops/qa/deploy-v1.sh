#!/usr/bin/env bash
# deploy-v1.sh [--fresh] — the v1 staging on the qa chain: the SAME DeployV1
# script that ships to Celo mainnet, on a chain carrying the real ERC-4337
# bytecode (install-aa.sh), with our self-hosted Alto bundler in front.
#
#   1. anvil (Base-like fees)     2. EntryPoint v0.6 + Coinbase Smart Wallet
#   3. DeployV1 (maintainer = anvil #2, distinct from the deployer, as on mainnet)
#   4. maintainer stakes + funds the paymaster
#   5. tooling seed: the qa sarraf deposits and is certified (time-warp past
#      the 7-day backing average — the ONE thing a dev chain fakes)
#   6. Alto simulation contracts, then bundler, guard, indexer
# Writes $QA_HOME/deployments/31337.{json,env}. --fresh wipes chain + indexer db.
set -euo pipefail
source "$(dirname "$0")/env.sh"
STACK="$REPO/ops/qa/stack.sh"
C="$REPO/packages/contracts"
RPC="$ANVIL_RPC"
MAINTAINER=$(cast wallet address --private-key "$MAINTAINER_KEY")
SARRAF=$(cast wallet address --private-key "$SARRAF_KEY")
# seed.mjs's personas (anvil #2..#5, PUBLIC): plain keys like the qa sarraf, so
# they can never register recovery words either, and the seed gives them more
# than the no-words limit.
PERSONAS=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC,0x90F79bf6EB2c4f870365E785982E1f101E93b906,0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65,0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc

if [ "${1:-}" = "--fresh" ]; then
  echo "== wiping qa chain + indexer db"
  "$STACK" stop indexer bundler anvil
  rm -f "$QA_STATE/anvil.json" "$QA_STATE"/indexer.db* "$QA_DEPLOYMENTS/$CHAIN_ID".*
fi

"$STACK" start anvil
for _ in $(seq 1 30); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.5; done
[ "$(cast chain-id --rpc-url "$RPC")" = "$CHAIN_ID" ] || { echo "FAIL: anvil not on chain $CHAIN_ID"; exit 1; }

echo "== 1. ERC-4337 stack (real mainnet bytecode, from Celo)"
"$REPO/ops/qa/install-aa.sh"

dep() { jq -r ".$1" "$QA_DEPLOYMENTS/$CHAIN_ID.json"; }
if [ -f "$QA_DEPLOYMENTS/$CHAIN_ID.json" ] && [ "$(cast code "$(dep iouToken)" --rpc-url "$RPC")" != "0x" ]; then
  echo "== 2. v1 already deployed on this chain"
else
  echo "== 2. DeployV1"
  # The qa sarraf and seed personas are plain keys (never any recovery words):
  # exempt from the no-words limit on this dev chain only.
  # DEMO BRANCH: courier mode makes the paymaster too big for the code size limit
  # without the IR pipeline (the courier check also lives in CourierPolicy).
  (cd "$C" && FOUNDRY_VIA_IR=true PRIVATE_KEY="$DEPLOYER_KEY" MAINTAINER="$MAINTAINER" \
     RECOVERY_SIGNER="$(cast wallet address --private-key "$RECOVERY_KEY")" DEV_WORDS_EXEMPT="$SARRAF,$PERSONAS${DEV_WORDS_EXEMPT_EXTRA:+,$DEV_WORDS_EXEMPT_EXTRA}" \
     forge script script/DeployV1.s.sol:DeployV1 --rpc-url "$RPC" --broadcast \
     >"$QA_LOGS/deploy.log" 2>&1) || { tail -20 "$QA_LOGS/deploy.log"; exit 1; }
  cp "$C/deployments/$CHAIN_ID.json" "$C/deployments/$CHAIN_ID.env" "$QA_DEPLOYMENTS/"
  grep -E "^  (iouToken|reservePool|paymaster|recoveryModule|protocolGuard) " "$QA_LOGS/deploy.log" || true

  echo "== 3. maintainer stakes + funds the paymaster"
  PM=$(dep paymaster)
  cast send "$(cast wallet address --private-key "$RECOVERY_KEY")" --value 1ether --private-key "$DEPLOYER_KEY" --rpc-url "$RPC" >/dev/null
  cast send "$PM" "addStake(uint32)" 86400 --value 1ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
  cast send "$PM" "deposit()" --value 10ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
  echo "   paymaster deposit: $(cast from-wei "$(cast call "$PM" "getDeposit()(uint256)" --rpc-url "$RPC" | cut -d' ' -f1)") ETH"
fi

# The qa sarraf pays its members' gas from its tank; MockTankSwap (dev chains
# only) sells ETH for mock USDT, so it needs some to sell.
PM=$(dep paymaster)
if [ "$(cast call "$PM" "tankOf(address)(uint256)" "$SARRAF" --rpc-url "$RPC" | cut -d' ' -f1)" = 0 ]; then
  cast send "$PM" "depositFor(address)" "$SARRAF" --value 5ether --private-key "$DEPLOYER_KEY" --rpc-url "$RPC" >/dev/null
fi
# Put in with stock(), never a bare balance: the mock would count that as the
# desk's own coin and buy all of it on a "take it all back".
SWAP=$(dep tankSwap)
if [ "$(cast call "$SWAP" "stocked()(uint256)" --rpc-url "$RPC" | cut -d' ' -f1)" = 0 ]; then
  cast send "$SWAP" "stock()" --value 1000ether --private-key "$DEPLOYER_KEY" --rpc-url "$RPC" >/dev/null
fi

echo "== 4. tooling seed: certify the qa sarraf $SARRAF"
REG=$(dep sarrafRegistry); POOL=$(dep reservePool); USDT=$(dep usdt)
if [ "$(cast call "$REG" "isCertified(address)(bool)" "$SARRAF" --rpc-url "$RPC")" = "true" ]; then
  echo "   already certified"
else
  cast send "$USDT" "mint(address,uint256)" "$SARRAF" 50000000000 --private-key "$DEPLOYER_KEY" --rpc-url "$RPC" >/dev/null
  cast send "$USDT" "approve(address,uint256)" "$POOL" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
  cast send "$POOL" "deposit(uint256)" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
  # A shortened TWAB_WINDOW (ops/demo) is waited out, keeping chain time = wall clock.
  if [ -n "${TWAB_WINDOW:-}" ]; then sleep $((TWAB_WINDOW + 5))
  else cast rpc evm_increaseTime 604801 --rpc-url "$RPC" >/dev/null; fi
  cast rpc evm_mine --rpc-url "$RPC" >/dev/null
  cast send "$REG" "evaluate()" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
  [ "$(cast call "$REG" "isCertified(address)(bool)" "$SARRAF" --rpc-url "$RPC")" = "true" ] \
    || { echo "FAIL: sarraf not certified"; exit 1; }
  echo "   ✓ certified with 50,000 USDT backing"
fi

echo "== 5. Alto's simulation contracts"
node "$REPO/ops/qa/alto-sims.mjs"

echo "== 6. (re)start bundler + guard + indexer"
"$STACK" restart bundler guard indexer
echo "== done. Build+publish the SPA with: ops/qa/publish-spa.sh"
