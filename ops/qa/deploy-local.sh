#!/usr/bin/env bash
# deploy-local.sh [--fresh] — deploy the full Dovizir system to the qa anvil
# and seed the demo world. --fresh wipes the chain + indexer DB first.
#
# Writes $QA_HOME/deployments/31337.{json,env} (the indexer and the SPA build
# read these). Never touches the repo's committed deployments/ files.
set -euo pipefail
source "$(dirname "$0")/env.sh"
STACK="$REPO/ops/qa/stack.sh"
C="$REPO/packages/contracts"

if [ "${1:-}" = "--fresh" ]; then
  echo "== wiping qa chain + indexer db"
  "$STACK" stop indexer anvil
  rm -f "$QA_STATE/anvil.json" "$QA_STATE"/indexer.db*
fi

"$STACK" start anvil
for _ in $(seq 1 30); do cast chain-id --rpc-url "$ANVIL_RPC" >/dev/null 2>&1 && break; sleep 0.5; done
[ "$(cast chain-id --rpc-url "$ANVIL_RPC")" = "$CHAIN_ID" ] || { echo "FAIL: anvil not on chain $CHAIN_ID"; exit 1; }

if [ -f "$QA_DEPLOYMENTS/$CHAIN_ID.json" ] && [ "$(cast code --rpc-url "$ANVIL_RPC" "$(jq -r .iouToken "$QA_DEPLOYMENTS/$CHAIN_ID.json")")" != "0x" ]; then
  echo "== system already deployed on this chain — re-seeding only"
else
  echo "== 1. core system (Deploy.s.sol)"
  mkdir -p "$C/deployments"   # gitignored; forge will not create it
  (cd "$C" && PRIVATE_KEY="$DEPLOYER_KEY" forge script script/Deploy.s.sol:Deploy \
     --rpc-url "$ANVIL_RPC" --broadcast >"$QA_LOGS/deploy.log" 2>&1) \
     || { tail -20 "$QA_LOGS/deploy.log"; exit 1; }

  addr_from_broadcast() {  # $1 = script file name
    jq -r '[.transactions[] | select(.transactionType=="CREATE")][0].contractAddress' \
      "$C/broadcast/$1/$CHAIN_ID/run-latest.json"
  }
  echo "== 2. PurchaseInsurance + KycRegistry"
  (cd "$C" && DEPLOYER_KEY="$DEPLOYER_KEY" forge script script/DeployPurchaseInsurance.s.sol:DeployPurchaseInsurance \
     --rpc-url "$ANVIL_RPC" --broadcast >>"$QA_LOGS/deploy.log" 2>&1)
  PI="$(addr_from_broadcast DeployPurchaseInsurance.s.sol)"
  (cd "$C" && DEPLOYER_KEY="$DEPLOYER_KEY" forge script script/DeployKycRegistry.s.sol:DeployKycRegistry \
     --rpc-url "$ANVIL_RPC" --broadcast >>"$QA_LOGS/deploy.log" 2>&1)
  KYC="$(addr_from_broadcast DeployKycRegistry.s.sol)"

  jq --arg pi "$PI" --arg kyc "$KYC" '. + {purchaseInsurance: $pi, kycRegistry: $kyc}' \
    "$C/deployments/$CHAIN_ID.json" > "$QA_DEPLOYMENTS/$CHAIN_ID.json"
  { cat "$C/deployments/$CHAIN_ID.env"
    echo "NEXT_PUBLIC_PURCHASE_INSURANCE_ADDRESS=$PI"
    echo "NEXT_PUBLIC_KYC_REGISTRY_ADDRESS=$KYC"; } > "$QA_DEPLOYMENTS/$CHAIN_ID.env"
  echo "   purchaseInsurance $PI"
  echo "   kycRegistry       $KYC"
fi

echo "== 3. seed the demo world"
node "$REPO/ops/qa/seed.mjs"

echo "== 4. (re)start guard + indexer"
"$STACK" restart guard indexer
echo "== done. Build+publish the SPA with: ops/qa/publish-spa.sh"
