#!/usr/bin/env bash
# demo.sh: one command for a QA-style deployment with every finished feature on
# (ops/demo/env.sh). See ops/demo/README.md.
#
#   demo.sh up [anvil|celo-sepolia] [--fresh]   deploy, start, build the app, seed
#   demo.sh status | stop
#   demo.sh fund <address> [CELO|ETH] [USDT]     test gas + test USDT (a new desk)
#   demo.sh warp <72h|…>                         local chain only (breaks pending deadlines)
#   demo.sh publish | seed                       rebuild the app / re-run the seed
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
cmd="${1:-status}"; shift || true

FRESH=""; TARGET=""
if [ "$cmd" = up ]; then
  for a in "$@"; do
    case "$a" in anvil|celo-sepolia) TARGET=$a ;; --fresh) FRESH=--fresh ;; *) echo "unknown argument $a"; exit 2 ;; esac
  done
fi
DH="${DEMO_HOME:-$HOME/dovizir-demo}"
export QA_TARGET="${TARGET:-$(cat "$DH/target" 2>/dev/null || echo anvil)}"
source "$HERE/env.sh"
QA="$REPO/ops/qa"
STACK="$QA/stack.sh"

seed() {
  (
    source "$QA/env.sh"
    export SARRAF_KEY QA_HOME CHAIN_ID ANVIL_RPC INDEXER_PORT
    [ "$QA_TARGET" = anvil ] || "$QA/fund.sh" "$QA_SARRAF_ADDRESS" 0.3 >/dev/null
    for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$INDEXER_PORT/push/key" >/dev/null && break; sleep 1; done
    "$REPO/services/indexer/node_modules/.bin/tsx" "$HERE/seed.mjs"
  )
}

case "$cmd" in
up)
  export PATH="$HOME/.foundry/bin:$PATH"
  for t in forge cast anvil caddy jq openssl node npm pnpm curl; do
    command -v "$t" >/dev/null || { echo "missing tool: $t"; exit 1; }
  done
  mkdir -p "$QA_HOME"
  [ -d "$REPO/services/indexer/node_modules" ] || (cd "$REPO" && pnpm install --frozen-lockfile)
  [ -f "$REPO/packages/contracts/lib/forge-std/src/Script.sol" ] || git -C "$REPO" submodule update --init --recursive
  if [ ! -x "$QA_HOME/alto/node_modules/.bin/alto" ]; then
    if [ -n "${ALTO_SRC:-}" ]; then cp -a "$ALTO_SRC" "$QA_HOME/alto"
    else npm i --silent --prefix "$QA_HOME/alto" "@pimlico/alto@0.0.21"; fi
  fi
  source "$QA/env.sh"
  if [ "$QA_TARGET" = anvil ]; then
    echo anvil > "$QA_HOME/target"
    "$STACK" stop web indexer guard bundler anvil
    "$QA/deploy-v1.sh" $FRESH
    "$STACK" start web
    "$QA/publish-spa.sh"
  else
    [ -z "$FRESH" ] || rm -f "${QA_DEPLOYMENTS:?}/${CHAIN_ID:?}".* "${QA_STATE:?}/indexer-${CHAIN_ID:?}".db*
    if [ ! -f "$QA_KEYS" ]; then
      "$QA/celo-sepolia.sh" keys
      echo "Fund the DEPLOYER above (~14 CELO), then run this command again."; exit 1
    fi
    "$QA/celo-sepolia.sh" deploy
    for i in $(seq 1 40); do
      out=$("$QA/celo-sepolia.sh" certify) || true
      echo "$out"
      case "$out" in *"certified: true"*) break ;; esac
      [ "$i" = 40 ] && { echo "FAIL: demo sarraf not certified"; exit 1; }
      sleep 30
    done
    "$QA/celo-sepolia.sh" switch
  fi
  seed
  echo
  echo "DEMO UP ($QA_TARGET): $PUBLIC_ORIGIN"
  echo "seeded sarraf's invite link: $PUBLIC_ORIGIN/welcome?sarraf=$(source "$QA/env.sh"; echo "$QA_SARRAF_ADDRESS")"
  ;;
status) "$STACK" status; echo "  target $QA_TARGET, home $QA_HOME, origin $PUBLIC_ORIGIN" ;;
stop) "$STACK" stop ;;
fund) "$QA/fund.sh" "$@" ;;
warp) "$QA/warp.sh" "$@" ;;
publish) "$QA/publish-spa.sh" ;;
seed) seed ;;
*) sed -n 2,11p "$0"; exit 2 ;;
esac
