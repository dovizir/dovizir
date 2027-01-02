#!/usr/bin/env bash
# celo-sepolia.sh {keys|status|deploy|certify|switch|faucet} — qa on Celo's PUBLIC
# testnet (chain 11142220): real 1 s blocks, Celo's fee market, a public
# explorer — the dress rehearsal of the Celo mainnet deploy, with free CELO.
#
#   keys     generate the TESTNET-ONLY keys once ($QA_HOME/celo-sepolia/keys.env, 600)
#   status   addresses + balances (fund the DEPLOYER from faucet.celo.org)
#   faucet   draw 3 CELO for the deployer via the faucet API ($QA_HOME/faucet.env:
#            CELO_FAUCET_KEY=…, created at faucet.celo.org with a GitHub login)
#   deploy   1. deployer hands CELO to maintainer / executor / utility / sarraf
#            2. ERC-4337 stack: EntryPoint v0.6 is already there; the Coinbase
#               Smart Wallet factory + implementation are NOT, so their original
#               deployments are REPLAYED through the Safe singleton factory —
#               same calldata, so the same addresses and bytecode as mainnet
#            3. Alto's simulation contracts   4. DeployV1 (test USDT, 15-min
#               backing window)   5. maintainer stakes + deposits
#            6. qa sarraf deposits 50,000 test USDT (certify ≥ 15 min later)
#   certify  the qa sarraf evaluates once its backing average has filled
#   switch   point the qa stack at Celo Sepolia (writes $QA_HOME/target),
#            restart bundler/guard/indexer and republish the SPA
#
# Everything here is idempotent: a re-run skips what is already on chain.
set -euo pipefail
export QA_TARGET=celo-sepolia
source "$(dirname "$0")/env.sh"
C="$REPO/packages/contracts"
RPC="$ANVIL_RPC"
SAFE_SINGLETON=0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7
# The Coinbase Smart Wallet v1.1 deployments on Celo MAINNET (implementation, factory).
CB_TXS=(0x5cc2cf7332322b45cfc5db838b67d88ee19d8f83c0dd290672904a329af372e1
        0x1ef2826857080229c5a1055df9c949aa9953da6f9f304da1e1acc893431c3895)
CB_ADDRS=(0x00000110dCdEdC9581cb5eCB8467282f2926534d 0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842)
MAINNET_RPC="${CELO_RPC:-https://forno.celo.org}"
STAKE="${STAKE:-1}"; DEPOSIT="${DEPOSIT:-1}"      # CELO, testnet sizes
TANK="${TANK:-2}"                                 # CELO, the qa sarraf's tank
DEP_JSON="$QA_DEPLOYMENTS/$CHAIN_ID.json"

need_keys() { [ -n "${DEPLOYER_KEY:-}" ] && [ -f "$QA_KEYS" ] || { echo "no testnet keys: run $0 keys"; exit 1; }; }
addr() { cast wallet address --private-key "$1"; }
bal() { cast balance "$1" --ether --rpc-url "$RPC"; }
send() { qa_send "$@" --private-key "$DEPLOYER_KEY"; }
dep() { jq -r ".$1" "$DEP_JSON"; }
# top_up <address> <CELO>: bring an address up to at least <CELO> from the deployer
top_up() {
  local have want; have=$(cast balance "$1" --rpc-url "$RPC"); want=$(cast to-wei "$2")
  local short; short=$(python3 -c "print(max(0, $want - $have))")
  [ "$short" = 0 ] || send "$1" --value "$short"
  echo "  $1 $(bal "$1") CELO"
}

cmd="${1:-status}"
case "$cmd" in
keys)
  mkdir -p "$(dirname "$QA_KEYS")"; chmod 700 "$(dirname "$QA_KEYS")"
  if [ -f "$QA_KEYS" ]; then echo "keys exist: $QA_KEYS"; else
    ( umask 077
      for k in DEPLOYER MAINTAINER SARRAF EXECUTOR UTILITY SEAL_OPENER; do
        cast wallet new --eoa --json | jq -r --arg k "$k" '.data|if type=="array" then .[0] else . end|"\($k)_KEY=\(.private_key)"'
      done > "$QA_KEYS" )
    echo "wrote $QA_KEYS (testnet only)"
  fi
  exec "$0" status
  ;;

status)
  need_keys
  echo "Celo Sepolia ($CHAIN_ID) via $RPC — block $(cast block-number --rpc-url "$RPC"), base fee $(cast to-unit "$(cast base-fee --rpc-url "$RPC")" gwei) gwei"
  for k in DEPLOYER MAINTAINER SARRAF EXECUTOR UTILITY; do v="${k}_KEY"; a=$(addr "${!v}"); printf "  %-10s %s %s CELO\n" "$k" "$a" "$(bal "$a")"; done
  [ -f "$DEP_JSON" ] && echo "  deployed: paymaster $(dep paymaster), deposit $(cast from-wei "$(cast call "$(dep paymaster)" 'getDeposit()(uint256)' --rpc-url "$RPC" | cut -d' ' -f1)") CELO" || echo "  not deployed yet"
  echo "  fund the DEPLOYER at https://faucet.celo.org/celo-sepolia (deploy needs ~14 CELO)"
  ;;

faucet)
  need_keys
  [ -f "$QA_HOME/faucet.env" ] || { echo "no $QA_HOME/faucet.env (CELO_FAUCET_KEY=…)"; exit 1; }
  set -a; source "$QA_HOME/faucet.env"; set +a
  curl -sf -X POST https://faucet.celo.org/api/faucet -H "authorization: Bearer $CELO_FAUCET_KEY" \
    -H 'content-type: application/json' -d "{\"beneficiary\":\"$(addr "$DEPLOYER_KEY")\",\"network\":\"celo-sepolia\"}"
  echo
  ;;

deploy)
  need_keys
  [ "$(cast chain-id --rpc-url "$RPC")" = "$CHAIN_ID" ] || { echo "RPC is not Celo Sepolia"; exit 1; }
  DEPLOYER=$(addr "$DEPLOYER_KEY"); MAINTAINER=$(addr "$MAINTAINER_KEY"); SARRAF=$(addr "$SARRAF_KEY")
  echo "== 1. hand out CELO from the deployer $DEPLOYER ($(bal "$DEPLOYER") CELO)"
  top_up "$MAINTAINER" "$(python3 -c "print($STAKE + $DEPOSIT + 0.5)")"
  top_up "$(addr "$EXECUTOR_KEY")" 1.5
  top_up "$(addr "$UTILITY_KEY")" 0.3
  top_up "$SARRAF" "$(python3 -c "print($TANK + 0.3)")"

  echo "== 2. Coinbase Smart Wallet v1.1 (replayed from Celo mainnet)"
  for i in 0 1; do
    a=${CB_ADDRS[$i]}
    if [ "$(cast codesize "$a" --rpc-url "$RPC")" != 0 ]; then echo "  = $a"; continue; fi
    tx=$(curl -sf -X POST -H 'content-type: application/json' --data \
      "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getTransactionByHash\",\"params\":[\"${CB_TXS[$i]}\"]}" "$MAINNET_RPC")
    [ "$(echo "$tx" | jq -r '.result.to')" = "${SAFE_SINGLETON,,}" ] || { echo "unexpected tx ${CB_TXS[$i]}"; exit 1; }
    send "$SAFE_SINGLETON" "$(echo "$tx" | jq -r '.result.input')" --gas-limit "$(cast to-dec "$(echo "$tx" | jq -r '.result.gas')")"
    [ "$(cast keccak "$(cast code "$a" --rpc-url "$RPC")")" = "$(cast keccak "$(cast code "$a" --rpc-url "$MAINNET_RPC")")" ] \
      || { echo "  ✗ $a: bytecode differs from mainnet"; exit 1; }
    echo "  + $a (bytecode identical to Celo mainnet)"
  done
  [ "$(cast codesize "$ENTRYPOINT_V06" --rpc-url "$RPC")" != 0 ] || { echo "no EntryPoint v0.6"; exit 1; }

  echo "== 3. Alto's simulation contracts"
  ANVIL_RPC="$RPC" node "$REPO/ops/qa/alto-sims.mjs"

  if [ -f "$DEP_JSON" ] && [ "$(cast codesize "$(dep iouToken)" --rpc-url "$RPC")" != 0 ]; then
    echo "== 4. v1 already deployed"
  else
    echo "== 4. DeployV1 (test USDT, ${TWAB_WINDOW}s backing window)"
    cast block-number --rpc-url "$RPC" > "$QA_DEPLOYMENTS/$CHAIN_ID.startblock"
    export DEV_WORDS_EXEMPT="$SARRAF" # a plain key can never register words (test chain only)
    # Older keys.env files have no opener key: sealed payments then stay off.
    if [ -n "${SEAL_OPENER_KEY:-}" ]; then SEAL_OPENER=$(RPC_URL="$RPC" node "$REPO/ops/prod/seal-opener.mjs"); export SEAL_OPENER; fi
    (cd "$C" && PRIVATE_KEY="$DEPLOYER_KEY" MAINTAINER="$MAINTAINER" BUSINESS_APPROVER="$SARRAF" TWAB_WINDOW="$TWAB_WINDOW" \
       forge script script/DeployV1.s.sol:DeployV1 --rpc-url "$RPC" --broadcast --slow \
       >"$QA_LOGS/deploy-celo-sepolia.log" 2>&1) || { tail -25 "$QA_LOGS/deploy-celo-sepolia.log"; exit 1; }
    mv "$C/deployments/$CHAIN_ID.json" "$C/deployments/$CHAIN_ID.env" "$QA_DEPLOYMENTS/"
    echo "  paymaster $(dep paymaster) · usdt $(dep usdt) (test token)"
  fi

  echo "== 5. maintainer stakes $STAKE + deposits $DEPOSIT CELO"
  PM=$(dep paymaster)
  cur=$(cast call "$PM" 'getDeposit()(uint256)' --rpc-url "$RPC" | cut -d' ' -f1)
  if [ "$cur" = 0 ]; then
    qa_send "$PM" "addStake(uint32)" 86400 --value "${STAKE}ether" --private-key "$MAINTAINER_KEY"
    qa_send "$PM" "deposit()" --value "${DEPOSIT}ether" --private-key "$MAINTAINER_KEY"
  fi
  echo "  deposit $(cast from-wei "$(cast call "$PM" 'getDeposit()(uint256)' --rpc-url "$RPC" | cut -d' ' -f1)") CELO"

  if [ "$(cast call "$PM" 'tankOf(address)(uint256)' "$SARRAF" --rpc-url "$RPC" | cut -d' ' -f1)" = 0 ]; then
    qa_send "$PM" "depositFor(address)" "$SARRAF" --value "${TANK}ether" --private-key "$SARRAF_KEY"
  fi

  echo "== 6. qa sarraf $SARRAF backs 50,000 test USDT"
  POOL=$(dep reservePool); USDT=$(dep usdt)
  if [ "$(cast call "$POOL" 'backingOf(address)(uint256)' "$SARRAF" --rpc-url "$RPC" | cut -d' ' -f1)" = 0 ]; then
    qa_send "$USDT" "mint(address,uint256)" "$SARRAF" 50000000000 --private-key "$SARRAF_KEY"
    qa_send "$USDT" "approve(address,uint256)" "$POOL" 50000000000 --private-key "$SARRAF_KEY"
    qa_send "$POOL" "deposit(uint256)" 50000000000 --private-key "$SARRAF_KEY"
  fi
  echo "  backing $(cast call "$POOL" 'backingOf(address)(uint256)' "$SARRAF" --rpc-url "$RPC" | awk '{print $1/1e6}') USDT — run '$0 certify' after ${TWAB_WINDOW}s"

  echo "== 7. wiring check"
  ALLOW_UNFUNDED=1 RPC_URL="$RPC" node "$REPO/ops/prod/verify-deployment.mjs" "$DEP_JSON" "$RPC" | tail -8
  ;;

certify)
  need_keys
  SARRAF=$(addr "$SARRAF_KEY"); REG=$(dep sarrafRegistry)
  if [ "$(cast call "$REG" 'isCertified(address)(bool)' "$SARRAF" --rpc-url "$RPC")" != true ]; then
    # Testnet only: the qa sarraf's key is the business approver.
    qa_send "$REG" "approveBusiness(address)" "$SARRAF" --private-key "$SARRAF_KEY"
    qa_send "$REG" "evaluate()" --private-key "$SARRAF_KEY" || true
  fi
  echo "qa sarraf $SARRAF certified: $(cast call "$REG" 'isCertified(address)(bool)' "$SARRAF" --rpc-url "$RPC")"
  ;;

switch)
  need_keys
  [ -f "$DEP_JSON" ] || { echo "deploy first"; exit 1; }
  echo celo-sepolia > "$QA_HOME/target"
  "$REPO/ops/qa/stack.sh" stop indexer bundler guard anvil
  "$REPO/ops/qa/stack.sh" start guard bundler indexer web
  "$REPO/ops/qa/publish-spa.sh"
  echo "qa now runs on Celo Sepolia. Back to the local chain: echo anvil > $QA_HOME/target && ops/qa/stack.sh restart"
  ;;

*) echo "usage: $0 {keys|status|faucet|deploy|certify|switch}"; exit 2 ;;
esac
