#!/usr/bin/env bash
# rehearse-fork.sh — run the WHOLE production stack (ops/prod/stack.sh +
# publish-spa.sh + Caddyfile.example) against a local anvil FORK of Celo
# mainnet, with throwaway prod dirs under a temp dir and private ports.
# Nothing is sent to Celo; no real key is read (anvil's public dev keys only).
#
#   1. anvil --fork-url forno --block-time 1 (interval mining: without it the
#      fork's clock freezes and the TWAB never matures)
#   2. DeployV1 exactly as deploy-mainnet.sh would; deployment moved to $T/prod
#   3. maintainer stake + deposit; a sarraf deposits REAL USDT and is certified
#   4. secrets dir as production has it: env (RPC_URL), executor.key/utility.key (600)
#   5. publish-spa.sh, stack.sh start (rpc bundler indexer web), and the root
#      Caddyfile.example served by a local caddy on :$ROOT_PORT
#   6. e2e-aa.mjs: a zero-balance account's sponsored first op via $ROOT/_bundler
#   7. curl through the root caddy: SPA + headers, /_indexer/health, /_rpc
#      (eth_chainId ok, a cheat method refused); health.mjs; then teardown.
# Needs anvil/cast/forge/caddy/jq and an Alto install (ALTO_HOME, default
# ~/dovizir-qa/alto — read-only use; the qa stack itself is never touched).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="$REPO/packages/contracts"
export PATH="$PATH:$HOME/.foundry/bin"
FORK_URL="${FORK_URL:-https://forno.celo.org}"
APORT="${APORT:-8756}" ROOT_PORT="${ROOT_PORT:-3120}"
export RPC_PROXY_PORT="${RPC_PROXY_PORT:-8565}" INDEXER_PORT="${INDEXER_PORT:-4110}"
export WEB_PORT="${WEB_PORT:-3110}" BUNDLER_PORT="${BUNDLER_PORT:-4447}" BUNDLER_ALTO_PORT="${BUNDLER_ALTO_PORT:-4448}"
# Production's setting (env.sh); stack.sh patches Alto, so it runs a COPY in $T.
ALTO_SRC="${ALTO_HOME:-$HOME/dovizir-qa/alto}"
# No bundler flag of its own: env.sh decides (as in prod); inherited ALTO_* vars are cleared (Alto reads them as flags).
for v in $(compgen -e | grep "^ALTO_" || true); do unset "$v"; done
for p in $APORT $ROOT_PORT $RPC_PROXY_PORT $INDEXER_PORT $WEB_PORT $BUNDLER_PORT $BUNDLER_ALTO_PORT; do
  case $p in 3000|4000|4337|8545|8645) echo "refusing qa port $p"; exit 1;; esac
  ! ss -ltn "( sport = :$p )" | grep -q LISTEN || { echo "port $p busy"; exit 1; }
done
[ ! -e "$C/deployments/42220.json" ] || { echo "refusing: $C/deployments/42220.json exists (a REAL deployment?)"; exit 1; }
# this script deletes the 42220 broadcast dir: it is gitignored, so after a real
# deploy it is the only copy of the deploy receipts. Never touch one we did not write.
[ ! -e "$C/broadcast/DeployV1.s.sol/42220" ] || { echo "refusing: $C/broadcast/DeployV1.s.sol/42220 exists (a REAL deploy's receipts?); move it away first"; exit 1; }

T="${REHEARSAL_DIR:-$(mktemp -d -t dovizir-prod-rehearsal.XXXX)}"
export PROD_HOME="$T/prod" PROD_SECRETS="$T/secrets" PROD_ORIGIN="http://127.0.0.1:$ROOT_PORT"
RPC="http://127.0.0.1:$APORT"; ROOT="$PROD_ORIGIN"
mkdir -p "$PROD_HOME/deployments"; ( umask 077; mkdir -p "$PROD_SECRETS" )
cp -a "$ALTO_SRC" "$T/alto"; export ALTO_HOME="$T/alto"

# anvil's PUBLIC dev keys — fork-only identities (#0 deployer, #1 sarraf, #2 maintainer, #8/#9 Alto).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
SARRAF_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
MAINTAINER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
EXECUTOR_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97
UTILITY_KEY=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6
MAINTAINER=$(cast wallet address "$MAINTAINER_KEY"); SARRAF=$(cast wallet address "$SARRAF_KEY")
MESH=0xf10e161027410128e63e75d0200fb6d34b2db243   # holds real Celo USDT liquidity
USDT=0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e

cleanup() {
  set +e
  "$REPO/ops/prod/stack.sh" stop >/dev/null 2>&1
  [ -n "${CADDY_PID:-}" ] && kill "$CADDY_PID" 2>/dev/null
  [ -n "${ANVIL_PID:-}" ] && kill "$ANVIL_PID" 2>/dev/null
  echo "(logs kept in $T)"
}
trap cleanup EXIT

echo "== 1. fork Celo mainnet → $RPC (block time 1 s)"
anvil --fork-url "$FORK_URL" --port "$APORT" --block-time 1 --silent > "$T/anvil.log" 2>&1 & ANVIL_PID=$!
for _ in $(seq 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
[ "$(cast chain-id --rpc-url "$RPC")" = 42220 ] || { echo "fork is not chain 42220"; exit 1; }
cast block-number --rpc-url "$RPC" > "$PROD_HOME/deployments/42220.startblock"
echo "   chain 42220, start block $(cat "$PROD_HOME/deployments/42220.startblock")"

echo "== 2. DeployV1 (production parameters for Celo)"
(cd "$C" && PRIVATE_KEY="$DEPLOYER_KEY" MAINTAINER="$MAINTAINER" BUSINESS_APPROVER="$SARRAF" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC" --broadcast --slow > "$T/deploy.log" 2>&1) || { tail -30 "$T/deploy.log"; exit 1; }
mv "$C/deployments/42220.json" "$C/deployments/42220.env" "$PROD_HOME/deployments/"
rm -rf "$C/broadcast/DeployV1.s.sol/42220"
DEP="$PROD_HOME/deployments/42220.json"; dep() { jq -r ".$1" "$DEP"; }
echo "   paymaster $(dep paymaster) · usdt $(dep usdt)"

echo "== 3. maintainer stake + deposit; sarraf certified with REAL USDT"
PM=$(dep paymaster); POOL=$(dep reservePool); REG=$(dep sarrafRegistry)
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
cast send "$USDT" "approve(address,uint256)" "$POOL" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast send "$POOL" "deposit(uint256)" 50000000000 --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast rpc evm_increaseTime 604801 --rpc-url "$RPC" >/dev/null; cast rpc evm_mine --rpc-url "$RPC" >/dev/null
# Rehearsal only: the sarraf's own key is the business approver.
cast send "$REG" "approveBusiness(address)" "$SARRAF" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast send "$REG" "evaluate()" --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
[ "$(cast call "$REG" 'isCertified(address)(bool)' "$SARRAF" --rpc-url "$RPC")" = true ] || { echo "sarraf not certified"; exit 1; }
echo "   sarraf $SARRAF certified"
RPC_URL="$RPC" node "$REPO/ops/prod/verify-deployment.mjs" "$DEP" "$RPC" | tail -2

echo "== 4. production secrets layout (throwaway)"
( umask 077
  printf 'RPC_URL=%s\nSARRAF_ADDRESSES=%s\n' "$RPC" "$SARRAF" > "$PROD_SECRETS/env"
  echo "$EXECUTOR_KEY $(cast wallet address "$EXECUTOR_KEY")" > "$PROD_SECRETS/executor.key"
  echo "$UTILITY_KEY $(cast wallet address "$UTILITY_KEY")" > "$PROD_SECRETS/utility.key" )
# Alto's simulation contracts (its own deploy fails on anvil's decayed base fee;
# on real Celo, Alto deploys them itself with the utility key).
QA_HOME="$(dirname "$ALTO_HOME")" ANVIL_RPC="$RPC" BUNDLER_UTILITY_KEY="$UTILITY_KEY" DEPLOYER_KEY="$DEPLOYER_KEY" \
  node "$REPO/ops/qa/alto-sims.mjs" > "$T/sims.log" 2>&1 || { tail -5 "$T/sims.log"; exit 1; }

echo "== 5. publish-spa.sh + stack.sh start + root caddy (Caddyfile.example)"
"$REPO/ops/prod/publish-spa.sh"
"$REPO/ops/prod/stack.sh" start
{ printf '{\n\tadmin off\n\tauto_https off\n\tpersist_config off\n}\n'
  sed -e "s#@SITE@#http://127.0.0.1:$ROOT_PORT#; s#@RPC_PROXY_PORT@#$RPC_PROXY_PORT#; s#@INDEXER_PORT@#$INDEXER_PORT#; s#@WEB_PORT@#$WEB_PORT#" \
    "$REPO/ops/prod/Caddyfile.example"; } > "$T/root.Caddyfile"
XDG_DATA_HOME="$T" XDG_CONFIG_HOME="$T" caddy run --config "$T/root.Caddyfile" --adapter caddyfile > "$T/root-caddy.log" 2>&1 & CADDY_PID=$!
jrpc() { curl -sf -X POST -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":${3:-[]}}" "$1"; }
for _ in $(seq 60); do jrpc "$ROOT/_bundler/rpc" eth_supportedEntryPoints >/dev/null 2>&1 && break; sleep 1; done
for _ in $(seq 60); do curl -sf "$ROOT/_indexer/health" >/dev/null 2>&1 && break; sleep 1; done
"$REPO/ops/prod/stack.sh" status

echo "== 6. a ZERO-balance account's first op, sponsored, via the prod bundler route"
E2E_DEPLOYMENT="$DEP" ANVIL_RPC="$RPC" SARRAF_KEY="$SARRAF_KEY" \
  "$REPO/services/indexer/node_modules/.bin/tsx" "$REPO/ops/qa/e2e-aa.mjs" "$ROOT/_bundler/rpc"

echo "== 7. through the root caddy"
fail() { echo "   ✗ $*"; exit 1; }
H=$(curl -sfD - -o "$T/index.html" "$ROOT/") || fail "SPA not served"
grep -q '<div id="root">' "$T/index.html" || fail "SPA shell missing"
for h in content-security-policy strict-transport-security x-frame-options permissions-policy; do
  grep -qi "^$h:" <<<"$H" || fail "missing header $h"
done
grep -qi "frame-ancestors 'none'" <<<"$H" || fail "CSP lacks frame-ancestors 'none'"
echo "   ✓ SPA 200 with CSP/HSTS/XFO/Permissions-Policy"
curl -sf "$ROOT/some/deep/link" | grep -q '<div id="root">' || fail "SPA fallback route"
echo "   ✓ deep link falls back to the SPA"
IH=$(curl -sf "$ROOT/_indexer/health") || fail "indexer health"
echo "   ✓ /_indexer/health $IH"
[ "$(jrpc "$ROOT/_rpc" eth_chainId | jq -r .result)" = 0xa4ec ] || fail "/_rpc eth_chainId"
echo "   ✓ /_rpc eth_chainId 0xa4ec (42220)"
jrpc "$ROOT/_rpc" anvil_setBalance '["0x0000000000000000000000000000000000000001","0x1"]' | jq -e .error >/dev/null || fail "/_rpc forwarded a cheat method"
echo "   ✓ /_rpc refuses non-allow-listed methods"
grep -rqF "$RPC" "$PROD_HOME/www" && fail "bundle contains the upstream RPC URL"
ext=$(grep -rhoE 'https://[a-zA-Z0-9.-]+\.[a-z]{2,}' "$PROD_HOME/www/assets" "$PROD_HOME/www/index.html" | sort -u | tr '\n' ' ')
echo "   bundle's absolute https hosts (CSP connect-src is 'self' — must be none called at runtime): ${ext:-none}"
grep -q '<script>' "$PROD_HOME/www/index.html" && fail "inline <script> in index.html (CSP script-src 'self' would block it)"
echo "   ✓ no inline script in the shell"
APP_URL="$ROOT/" INDEXER_URL="$ROOT/_indexer" BUNDLER_URL="$ROOT/_bundler/rpc" RPC_URL="$RPC" DEPLOYMENT="$DEP" \
  EXECUTOR="$(cast wallet address "$EXECUTOR_KEY")" node "$REPO/ops/prod/health.mjs"
echo "== REHEARSAL OK"
