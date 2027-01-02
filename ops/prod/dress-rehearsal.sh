#!/usr/bin/env bash
# dress-rehearsal.sh: the FULL production go-live, rehearsed on a local anvil
# fork of Celo mainnet and driven by the REAL production scripts, in the order
# README.md gives them. Nothing is sent to Celo and no real key is read: the
# identities are anvil's PUBLIC dev keys, and every prod dir is a throwaway
# under $T (the real ~/.dovizir-prod and ~/dovizir-prod are never touched).
#
#   1. anvil --fork-url forno --block-time 1, with the base fee held at Celo's
#      real 200 gwei (anvil would otherwise decay it towards 0 on empty blocks)
#   2. deploy-mainnet.sh ITSELF: a throwaway cast keystore as DEPLOYER, the
#      typed confirmation piped in. Its deployments/ files are moved to $T.
#   3. the maintainer steps deploy-mainnet.sh prints (stake + deposit), run
#      verbatim with the maintainer dev key; then verify-deployment.mjs must say
#      ALL CHECKS PASSED
#   4. the secrets dir as README §2.1 lays it out; Alto installed per §2.3
#   5. publish-spa.sh, stack.sh start, and the root Caddyfile.example served by a
#      local caddy as https://localhost:$ROOT_PORT (`tls internal`)
#   6. curl checks through the root caddy (headers, SPA fallback, /_rpc allow-list)
#   7. health.mjs
#   8. the FULL browser e2e (ops/qa/e2e-browser.mjs, E2E_TARGET=celo-fork) under
#      the DEFAULT production rate limits; test USDT is real Tether taken from the
#      Legacy Mesh pool by impersonation and the 7-day/72-hour waits are warped
#      (ops/qa/fork/*.sh, fork-only tooling)
#   8c. ops/qa/e2e-toman-escrow.mjs: the toman escrow's sponsored steps (member
#      and StepRouter paths) through /_bundler, also with --quick
#   9. backup.sh, then a restore drill: the backup restored over a used database, a
#      second indexer started on it, and it must serve the same state
#
#   ops/prod/dress-rehearsal.sh [--quick]     (--quick: skip step 8; HOLD=1 keeps the stack up at exit)
# Needs anvil/cast/forge/caddy/jq/openssl/python3, playwright-core in
# /home/dovizir/tools/pw, and network access to forno.celo.org and npm.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="$REPO/packages/contracts"
QUICK=0; [ "${1:-}" = --quick ] && QUICK=1
export PATH="$HOME/.foundry/bin:$PATH"
FORK_URL="${FORK_URL:-https://forno.celo.org}"
APORT="${APORT:-8756}" ROOT_PORT="${ROOT_PORT:-3120}" RESTORE_PORT="${RESTORE_PORT:-4111}"
export RPC_PROXY_PORT="${RPC_PROXY_PORT:-8565}" INDEXER_PORT="${INDEXER_PORT:-4110}"
export WEB_PORT="${WEB_PORT:-3110}" BUNDLER_PORT="${BUNDLER_PORT:-4447}" BUNDLER_ALTO_PORT="${BUNDLER_ALTO_PORT:-4448}"
# The bundler runs EXACTLY production's topology and flags: stack.sh starts
# bundler-guard.mjs on the public $BUNDLER_PORT and Alto (patched, env.sh's
# ALTO_SAFE_MODE) on the private $BUNDLER_ALTO_PORT. No bundler setting may come
# from the rehearsal: Alto reads every ALTO_* env var as a flag (yargs
# .env("ALTO")), so none is inherited from the caller's shell. An ALTO_HOME given
# by the caller is only a SOURCE to copy (stack.sh patches Alto in place).
ALTO_SRC="${ALTO_HOME:-}"
for v in $(compgen -e | grep '^ALTO_' || true); do unset "$v"; done
for p in $APORT $ROOT_PORT $RESTORE_PORT $RPC_PROXY_PORT $INDEXER_PORT $WEB_PORT $BUNDLER_PORT $BUNDLER_ALTO_PORT; do
  case $p in 3000|4000|4337|8545|8645|8555|4100|3100|4437|4438) echo "refusing qa/prod port $p"; exit 1;; esac
  ! ss -ltn "( sport = :$p )" | grep -q LISTEN || { echo "port $p busy"; exit 1; }
done
for f in json env startblock; do
  [ ! -e "$C/deployments/42220.$f" ] || { echo "refusing: $C/deployments/42220.$f exists (a REAL deployment?)"; exit 1; }
done
# cleanup() deletes the 42220 broadcast dir: it is gitignored, so after a real
# deploy it is the only copy of the deploy receipts. Never touch one we did not write.
[ ! -e "$C/broadcast/DeployV1.s.sol/42220" ] || { echo "refusing: $C/broadcast/DeployV1.s.sol/42220 exists (a REAL deploy's receipts?); move it away first"; exit 1; }
# The rehearsal's deployer is a dev key; a real one must never be in scope.
unset PRIVATE_KEY TWAB_WINDOW ETHERSCAN_API_KEY ETH_KEYSTORE ETH_KEYSTORE_ACCOUNT ETH_PASSWORD

T="${REHEARSAL_DIR:-$(mktemp -d -t dovizir-dress-rehearsal.XXXX)}"
export PROD_HOME="$T/prod" PROD_SECRETS="$T/secrets"
export PROD_ORIGIN="https://localhost:$ROOT_PORT"
export ALTO_HOME="$PROD_HOME/alto"   # env.sh's default under PROD_HOME
RPC="http://127.0.0.1:$APORT"; ROOT="$PROD_ORIGIN"
case "$PROD_SECRETS" in "$HOME/.dovizir-prod"*) echo "refusing the real secrets dir"; exit 1;; esac
mkdir -p "$PROD_HOME/deployments"; ( umask 077; mkdir -p "$PROD_SECRETS" "$T/keystore" )

# anvil's PUBLIC dev keys: fork-only identities (#0 deployer, #2 maintainer, #8/#9 Alto).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
MAINTAINER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
EXECUTOR_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97
UTILITY_KEY=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6
MAINTAINER=$(cast wallet address "$MAINTAINER_KEY")
APPROVER=0x14dC79964da2C08b23698B3D3cc7Ca32193d9955   # anvil #7: approves businesses, fork only
BASE_FEE=200000000000   # Celo mainnet's base fee (measured 2026-12: 200 gwei)

cleanup() {
  set +e
  if [ -n "${HOLD:-}" ]; then   # HOLD=1: keep the stack up for debugging until $T/release exists
    echo "(HOLD: stack kept up; touch $T/release to tear down)"
    while [ ! -e "$T/release" ]; do sleep 2; done
  fi
  "$REPO/ops/prod/stack.sh" stop >/dev/null 2>&1
  for p in "${RESTORE_PID:-}" "${CADDY_PID:-}" "${PIN_PID:-}" "${ANVIL_PID:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  # A failed run must not leave fork addresses in the repo's deployments/.
  for f in json env startblock; do rm -f "$C/deployments/42220.$f"; done
  rm -rf "$C/broadcast/DeployV1.s.sol/42220"
  echo "(logs and state kept in $T)"
}
trap cleanup EXIT
fail() { echo "   ✗ $*"; exit 1; }

echo "== 1. fork Celo mainnet → $RPC (block time 1 s, base fee held at 200 gwei)"
# A few blocks back: the public node is several servers, and not all have the newest block yet.
FORK_BLOCK=$(( $(cast block-number --rpc-url "$FORK_URL") - 10 ))
anvil --fork-url "$FORK_URL" --fork-block-number "$FORK_BLOCK" --port "$APORT" --block-time 1 --base-fee "$BASE_FEE" --silent > "$T/anvil.log" 2>&1 & ANVIL_PID=$!
for _ in $(seq 90); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
[ "$(cast chain-id --rpc-url "$RPC")" = 42220 ] || fail "fork is not chain 42220"
# Celo's base fee does not decay on empty blocks the way anvil's EIP-1559 does.
( while kill -0 "$ANVIL_PID" 2>/dev/null; do
    cast rpc anvil_setNextBlockBaseFeePerGas "$BASE_FEE" --rpc-url "$RPC" >/dev/null 2>&1; sleep 0.4
  done ) & PIN_PID=$!

# anvil's public dev addresses carry code (EIP-7702 delegations) on real Celo:
# clear it for the two that sign contract setup. The executor keeps its own: it
# sweeps part of each refund (see EXECUTOR_FAST_BURN below), and with it cleared
# Alto 0.0.21 resubmits landed bundles ("nonce too low"), which then revert
# (AA25). Seen the same way on the release before the tanks.
for k in "$DEPLOYER_KEY" "$MAINTAINER_KEY"; do
  cast rpc anvil_setCode "$(cast wallet address "$k")" 0x --rpc-url "$RPC" >/dev/null
done

echo "== 2. deploy-mainnet.sh (throwaway keystore; typed confirmation piped in)"
PW="$T/keystore/password"; ( umask 077; openssl rand -hex 16 > "$PW" )
cast wallet import deployer --private-key "$DEPLOYER_KEY" --keystore-dir "$T/keystore" --unsafe-password "$(cat "$PW")" >/dev/null
# README "Sealed payments": env.sh generates the opener's key (throwaway here), and
# the deployment names its account.
SEAL_OPENER=$(bash -c 'source "$1/ops/prod/env.sh"; set -a; source "$PROD_SECRETS/indexer-secrets.env"; RPC_URL="$2" node "$1/ops/prod/seal-opener.mjs"' _ "$REPO" "$RPC") \
  || fail "seal-opener.mjs"
echo "DEPLOY 42220" | RPC_URL="$RPC" MAINTAINER="$MAINTAINER" BUSINESS_APPROVER="$APPROVER" SEAL_OPENER="$SEAL_OPENER" \
  DEPLOYER="--keystore $T/keystore/deployer --password-file $PW" \
  "$REPO/ops/prod/deploy-mainnet.sh" > "$T/deploy.log" 2>&1 || { tail -40 "$T/deploy.log"; fail "deploy-mainnet.sh failed"; }
grep -E "^  [✓!✗]|deploy block|wrote" "$T/deploy.log" | sed 's/^/   /' | tail -12
mv "$C/deployments/42220.json" "$C/deployments/42220.env" "$C/deployments/42220.startblock" "$PROD_HOME/deployments/"
rm -rf "$C/broadcast/DeployV1.s.sol/42220"
DEP="$PROD_HOME/deployments/42220.json"; dep() { jq -r ".$1" "$DEP"; }
echo "   paymaster $(dep paymaster) · usdt $(dep usdt) · start block $(cat "$PROD_HOME/deployments/42220.startblock")"

echo "== 3. the maintainer steps, exactly as deploy-mainnet.sh printed them"
grep -E '^  cast send ' "$T/deploy.log" > "$T/maintainer-steps.sh" || fail "deploy-mainnet.sh printed no maintainer steps"
[ "$(wc -l < "$T/maintainer-steps.sh")" = 2 ] || fail "expected 2 maintainer commands"
while read -r line; do
  cmd="${line//\$RPC_URL/$RPC}"; cmd="${cmd//<maintainer signer>/--private-key $MAINTAINER_KEY}"
  echo "   $(sed -E 's/--private-key 0x[0-9a-f]+/--private-key <maintainer>/' <<<"$cmd")"
  eval "$cmd" >/dev/null
done < "$T/maintainer-steps.sh"
RPC_URL="$RPC" node "$REPO/ops/prod/verify-deployment.mjs" "$DEP" > "$T/verify.log" 2>&1 || { cat "$T/verify.log"; fail "verify-deployment.mjs"; }
grep -E "deposit|window|ALL CHECKS" "$T/verify.log" | sed 's/^/   /'

echo "== 4. production secrets layout (throwaway) + Alto"
( umask 077
  printf 'RPC_URL=%s\nPROD_ORIGIN=%s\nSARRAF_ADDRESSES=\n' "$RPC" "$PROD_ORIGIN" > "$PROD_SECRETS/env"
  echo "$EXECUTOR_KEY $(cast wallet address "$EXECUTOR_KEY")" > "$PROD_SECRETS/executor.key"
  echo "$UTILITY_KEY $(cast wallet address "$UTILITY_KEY")" > "$PROD_SECRETS/utility.key"
  chmod 600 "$PROD_SECRETS"/* )
if [ -n "$ALTO_SRC" ]; then   # a COPY: stack.sh patches it, the source is never touched
  [ -x "$ALTO_SRC/node_modules/.bin/alto" ] || fail "no Alto at ALTO_HOME=$ALTO_SRC"
  cp -a "$ALTO_SRC" "$ALTO_HOME"
else                          # README §2.3, verbatim
  npm i --silent --prefix "$ALTO_HOME" "@pimlico/alto@0.0.21" > "$T/alto-install.log" 2>&1 || { tail "$T/alto-install.log"; fail "Alto install"; }
fi
grep -q '"version": "0.0.21"' "$ALTO_HOME/node_modules/@pimlico/alto/package.json" || fail "Alto is not 0.0.21 (alto-patch.mjs is pinned to it)"

echo "== 5. publish-spa.sh + stack.sh start + root caddy (Caddyfile.example, tls internal)"
"$REPO/ops/prod/publish-spa.sh" | sed 's/^/   /'
"$REPO/ops/prod/stack.sh" start | sed 's/^/   /'
{ printf '{\n\tadmin off\n\tpersist_config off\n\tskip_install_trust\n\tauto_https disable_redirects\n}\n'
  sed -e "s#@SITE@#localhost:$ROOT_PORT#; s#@RPC_PROXY_PORT@#$RPC_PROXY_PORT#; s#@INDEXER_PORT@#$INDEXER_PORT#; s#@WEB_PORT@#$WEB_PORT#" \
      -e "s#^localhost:$ROOT_PORT {#&\n\tbind 127.0.0.1\n\ttls internal#" \
    "$REPO/ops/prod/Caddyfile.example"; } > "$T/root.Caddyfile"
caddy validate --config "$T/root.Caddyfile" --adapter caddyfile > "$T/root-caddy-validate.log" 2>&1 || { cat "$T/root-caddy-validate.log"; fail "Caddyfile.example does not validate"; }
XDG_DATA_HOME="$T/caddy" XDG_CONFIG_HOME="$T/caddy" caddy run --config "$T/root.Caddyfile" --adapter caddyfile > "$T/root-caddy.log" 2>&1 & CADDY_PID=$!
CA="$T/caddy/caddy/pki/authorities/local/root.crt"
for _ in $(seq 30); do [ -f "$CA" ] && curl -sf --cacert "$CA" "$ROOT/" -o /dev/null && break; sleep 1; done
export NODE_EXTRA_CA_CERTS="$CA"   # node (health.mjs, e2e) trusts the local CA
CURL=(curl -sf --cacert "$CA")
jrpc() { "${CURL[@]}" -X POST -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":${3:-[]}}" "$1"; }
for _ in $(seq 120); do jrpc "$ROOT/_bundler/rpc" eth_supportedEntryPoints >/dev/null 2>&1 && break; sleep 1; done
for _ in $(seq 60); do "${CURL[@]}" "$ROOT/_indexer/health" >/dev/null 2>&1 && break; sleep 1; done
"$REPO/ops/prod/stack.sh" status | sed 's/^/   /'
for _ in $(seq 30); do grep -iq "^\[sealed-pay\] on, opening from $SEAL_OPENER" "$PROD_HOME/logs/indexer.log" && break; sleep 1; done
grep -iq "^\[sealed-pay\] on, opening from $SEAL_OPENER" "$PROD_HOME/logs/indexer.log" || fail "sealed payments are off: $(grep -m1 'sealed-pay' "$PROD_HOME/logs/indexer.log")"
echo "   ✓ sealed payments on, opened by $SEAL_OPENER"

echo "== 5b. the bundler is production's: guard public, Alto private, stack.sh's flags"
APID=$(cat "$PROD_HOME/state/bundler.pid"); GPID=$(cat "$PROD_HOME/state/guard.pid")
ARGV=$(tr '\0' ' ' < "/proc/$APID/cmdline"); echo "   alto: ${ARGV#*node_modules/.bin/}"
# The flags stack.sh passes (and nothing else), with env.sh's values: compared literally.
read -r EP06 SAFE < <(bash -c 'source "$1/ops/prod/env.sh" >/dev/null 2>&1; echo "$ENTRYPOINT_V06 $ALTO_SAFE_MODE"' _ "$REPO")
WANT="--entrypoints $EP06 --port $BUNDLER_ALTO_PORT --safe-mode $SAFE --min-entity-stake 0 --min-entity-unstake-delay 0 --block-time 1000 --log-level warn"
[ "${ARGV#*node_modules/.bin/alto }" = "$WANT " ] || fail "Alto's argv is not production's: '$ARGV' (want '$WANT')"
AENV=$(tr '\0' '\n' < "/proc/$APID/environ" | grep '^ALTO_' | cut -d= -f1 | sort | tr '\n' ' ')
[ "$AENV" = "ALTO_EXECUTOR_PRIVATE_KEYS ALTO_HOME ALTO_RPC_URL ALTO_SAFE_MODE ALTO_UTILITY_PRIVATE_KEY " ] \
  || fail "Alto's ALTO_* env is not exactly stack.sh's + env.sh's: $AENV"
[ "$(tr '\0' '\n' < "/proc/$APID/environ" | grep '^ALTO_SAFE_MODE=')" = "ALTO_SAFE_MODE=$SAFE" ] || fail "ALTO_SAFE_MODE is not env.sh's $SAFE"
node "$REPO/ops/prod/alto-patch.mjs" --check "$ALTO_HOME" >/dev/null || fail "Alto is not patched (alto-patch.mjs --check)"
grep -q "ops/prod/bundler-guard.mjs" "/proc/$GPID/cmdline" || fail "no bundler-guard on the public port"
ss -ltnp "( sport = :$BUNDLER_PORT )" | grep -q "pid=$GPID," || fail "the public :$BUNDLER_PORT is not bundler-guard"
ss -ltnp "( sport = :$BUNDLER_ALTO_PORT )" | grep -q "127.0.0.1:$BUNDLER_ALTO_PORT" || fail "Alto :$BUNDLER_ALTO_PORT is not loopback-only"
jrpc "$ROOT/_bundler/rpc" debug_bundler_dumpMempool "[\"$EP06\"]" | jq -e '.error.message | test("not available")' >/dev/null \
  || fail "/_bundler answered a debug_* method: the guard is not in front of Alto"
# rc3: the guard runs with env.sh's per-IP limit and its book (penalties, in-flight cap, breaker) in a 0600 state file.
GLINE=$(grep -m1 "^bundler-guard :$BUNDLER_PORT" "$PROD_HOME/logs/guard.log" || true); echo "   guard: ${GLINE#bundler-guard }"
grep -q "/min/IP" <<<"$GLINE" || fail "bundler-guard has no per-IP limit (BUNDLER_RATE_PER_MIN_IP)"
# rc4: the three fair-shared lanes, each with a budget (never "unlimited" in production).
grep -Eq "lanes known [0-9]+/min / send [0-9]+/min / read [0-9]+/min fair-shared" <<<"$GLINE" \
  || fail "bundler-guard lanes not all limited (BUNDLER_RATE_PER_MIN_KNOWN / _SEND / _READ)"
! grep -q "BUNDLER_RATE_PER_MIN_GLOBAL is IGNORED" "$PROD_HOME/logs/guard.log" || fail "a stale BUNDLER_RATE_PER_MIN_GLOBAL is set"
# rc4: /_rpc's global budget is fair-shared by subnet too (a single bucket: ~17 IPs refused everyone).
RLINE=$(grep -m1 "^rpc-guard :$RPC_PROXY_PORT" "$PROD_HOME/logs/rpc.log" || true); echo "   rpc: ${RLINE#rpc-guard }"
grep -Eq "[0-9]+/min fair-shared by /24 and /48, [0-9]+/min/IP" <<<"$RLINE" || fail "rpc-guard has no fair-shared global limit (RPC_RATE_PER_MIN_GLOBAL)"
grep -q "state $PROD_HOME/state/bundler-guard.json" <<<"$GLINE" || fail "bundler-guard keeps no state file"
grep -q "^HEALTH_STATE=$PROD_HOME/logs/health-state.json$" < <(tr '\0' '\n' < "/proc/$GPID/environ") || fail "bundler-guard does not read health.mjs's state"
echo "   ✓ $ROOT/_bundler → bundler-guard :$BUNDLER_PORT → Alto 127.0.0.1:$BUNDLER_ALTO_PORT (patched, safe mode $SAFE, prod flags); debug_* refused"
echo "   ! REHEARSAL-ONLY (not bundler flags): the chain is an anvil fork with its base fee pinned to 200 gwei, and the"
echo "   ! executor/utility keys are anvil dev keys. See ops/prod/README.md \"What the rehearsal cannot reproduce\"."

echo "== 6. through the root caddy"
H=$("${CURL[@]}" -D - -o "$T/index.html" "$ROOT/") || fail "SPA not served"
grep -q '<div id="root">' "$T/index.html" || fail "SPA shell missing"
for h in content-security-policy strict-transport-security x-frame-options permissions-policy; do
  grep -qi "^$h:" <<<"$H" || fail "missing header $h"
done
grep -qi "frame-ancestors 'none'" <<<"$H" || fail "CSP lacks frame-ancestors 'none'"
echo "   ✓ SPA 200 with CSP/HSTS/XFO/Permissions-Policy"
"${CURL[@]}" "$ROOT/some/deep/link" | grep -q '<div id="root">' || fail "SPA fallback route"
echo "   ✓ deep link falls back to the SPA"
[ "$(jrpc "$ROOT/_rpc" eth_chainId | jq -r .result)" = 0xa4ec ] || fail "/_rpc eth_chainId"
echo "   ✓ /_rpc eth_chainId 0xa4ec (42220)"
jrpc "$ROOT/_rpc" anvil_setBalance '["0x0000000000000000000000000000000000000001","0x1"]' | jq -e .error >/dev/null || fail "/_rpc forwarded a cheat method"
echo "   ✓ /_rpc refuses non-allow-listed methods"
grep -q '<script>' "$PROD_HOME/www/index.html" && fail "inline <script> in index.html (CSP script-src 'self' would block it)"
echo "   ✓ no inline script in the shell"

echo "== 7. health.mjs"
# EXECUTOR_FAST_BURN=4 (production: 2): here the swept refunds alone come to
# about 2 CELO over the e2e. Reverted bundles still alert at production's limit.
HEALTH=(env APP_URL="$ROOT/" INDEXER_URL="$ROOT/_indexer" BUNDLER_URL="$ROOT/_bundler/rpc" RPC_URL="$RPC"
  EXECUTOR_FAST_BURN=4 DEPLOYMENT="$DEP" HEALTH_STATE="$PROD_HOME/logs/health-state.json" EXECUTOR="$(cast wallet address "$EXECUTOR_KEY")" node "$REPO/ops/prod/health.mjs")
"${HEALTH[@]}" | sed 's/^/   /'

if [ "$QUICK" = 0 ]; then
  echo "== 8. the FULL browser e2e on the fork (default production rate limits)"
  ( umask 077; echo "MAINTAINER_KEY=$MAINTAINER_KEY" > "$T/maintainer.keys" )
  LEAF_SPKI=$(openssl s_client -connect "127.0.0.1:$ROOT_PORT" -servername localhost </dev/null 2>/dev/null \
    | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
  mkdir -p "$T/e2e"
  E2E_TARGET=celo-fork E2E_RPC="$RPC" FORK_RPC="$RPC" E2E_DEPLOYMENT="$DEP" E2E_MAINTAINER_KEYS="$T/maintainer.keys" \
    E2E_CHROMIUM_ARGS="--ignore-certificate-errors-spki-list=$LEAF_SPKI" OUT="${E2E_OUT:-$T/e2e}" \
    node "$REPO/ops/qa/e2e-browser.mjs" "$ROOT" 2>&1 | tee "$T/e2e.log" | sed 's/^/   /' || true
  grep -q "^BROWSER E2E OK" "$T/e2e.log" || fail "browser e2e failed (screenshots in ${E2E_OUT:-$T/e2e})"
  if grep -q '"rate limited"\|status 429\| 429 ' "$T/e2e.log" "$PROD_HOME/logs/"*.log 2>/dev/null; then
    echo "   ! a rate limit answered 429 during the e2e (see $T/e2e.log)"
  fi
  "${HEALTH[@]}" | sed 's/^/   /'   # still healthy after the e2e (and after the warps)
  # rc3: the honest e2e (real passkey ops through the guard) must not have tripped the book.
  GS="$PROD_HOME/state/bundler-guard.json"
  [ -f "$GS" ] || fail "no bundler-guard state file after the e2e"
  [ "$(stat -c %a "$GS")" = 600 ] || fail "$GS has mode $(stat -c %a "$GS"), not 600"
  NOW_MS=$(($(date +%s) * 1000))
  PEN=$(jq --argjson now "$NOW_MS" '[.senders[] | select(.until > $now)] | length' "$GS")
  REV=$(jq --argjson now "$NOW_MS" '[.reverts[] | select(.t > $now - 1800000)] | length' "$GS")
  GOOD=$(jq '.good | length' "$GS")
  echo "   guard book after the e2e: $PEN sender(s) penalised, $REV reverted bundle(s) in the breaker window, $GOOD known sender(s)"
  [ "$PEN" = 0 ] || fail "the honest e2e got $PEN sender(s) penalised (see $PROD_HOME/logs/guard.log)"
  [ "$GOOD" -gt 0 ] || fail "the guard saw no included op during the e2e (it is not tracking Alto's statuses)"
  ! grep -q "BREAKER OPEN" "$PROD_HOME/logs/guard.log" || fail "the honest e2e opened the guard's breaker"
fi

echo "== 8c. toman escrow: sponsored steps through /_bundler (guard → Alto), ordinary and StepRouter paths"
# Also in --quick: the toman escrow has no browser flow yet, so this is its only
# end-to-end check against production's bundler.
E2E_RPC="$RPC" E2E_DEPLOYMENT="$DEP" E2E_BUNDLER="$ROOT/_bundler/rpc" \
  "$REPO/services/indexer/node_modules/.bin/tsx" "$REPO/ops/qa/e2e-toman-escrow.mjs" 2>&1 | tee "$T/e2e-toman.log" | sed 's/^/   /' || true
grep -q "^TOMAN ESCROW E2E OK" "$T/e2e-toman.log" || fail "toman escrow e2e failed (see $T/e2e-toman.log)"
"${HEALTH[@]}" | sed 's/^/   /'   # still healthy after the routed steps

echo "== 9. backup.sh + restore drill"
DB="$PROD_HOME/state/indexer-42220.db"
"$REPO/ops/prod/backup.sh" "$DB" "$PROD_HOME/backups" 30 "$PROD_HOME/sarraf-profiles.json" "$PROD_HOME/sarraf-logos" | sed 's/^/   /'
# Restore exactly as README §4 says, into a second prod home that already holds
# the live database and its -wal, as the box does.
R="$T/restore"; mkdir -p "$R/state"
cp "$DB"* "$R/state/"
[ -s "$R/state/indexer-42220.db-wal" ] || fail "restore drill: no -wal to restore over"
gunzip -c "$(ls -t "$PROD_HOME"/backups/indexer-*.db.gz | head -1)" > "$R/state/indexer-42220.db.new"
rm -f "$R/state/indexer-42220.db-wal" "$R/state/indexer-42220.db-shm"
mv "$R/state/indexer-42220.db.new" "$R/state/indexer-42220.db"
FILES=$(ls -t "$PROD_HOME"/backups/files-*.tar.gz 2>/dev/null | head -1 || true)
[ -n "$FILES" ] && tar -xzf "$FILES" -C "$R"
(
  set -a; source "$PROD_SECRETS/indexer-secrets.env"; set +a
  cd "$REPO/services/indexer"
  START_BLOCK="$(cat "$PROD_HOME/deployments/42220.startblock")" RPC_URL="$RPC" CHAIN_ID=42220 PORT="$RESTORE_PORT" \
  DEPLOYMENTS_DIR="$PROD_HOME/deployments" DB_PATH="$R/state/indexer-42220.db" SARRAF_PROFILES_PATH="$R/sarraf-profiles.json" \
    exec node_modules/.bin/tsx src/server.ts > "$T/restore-indexer.log" 2>&1
) & RESTORE_PID=$!
for _ in $(seq 60); do curl -sf "http://127.0.0.1:$RESTORE_PORT/health" >/dev/null 2>&1 && break; sleep 1; done
curl -sf "http://127.0.0.1:$RESTORE_PORT/health" >/dev/null || { tail "$T/restore-indexer.log"; fail "restored indexer did not start"; }
# The restored copy resumes from the backup's cursor: wait until it has re-synced
# past where the live indexer is now, so both serve the same chain-derived state.
synced() { curl -sf "http://127.0.0.1:$1/health" | jq -r '.lastSyncedBlock // 0'; }
live=$(synced "$INDEXER_PORT")
for _ in $(seq 120); do [ "$(synced "$RESTORE_PORT")" -ge "$live" ] && break; sleep 1; done
[ "$(synced "$RESTORE_PORT")" -ge "$live" ] || fail "restored indexer never caught up to block $live"
sleep 3   # and one more poll on both, past the same head
paths=(/admin/sarrafs /stats "/rates?fiat=IRR")
if [ "$QUICK" = 0 ]; then
  DESK=$(grep -oE 'desk account 0x[0-9a-fA-F]{40}' "$T/e2e.log" | head -1 | awk '{print $3}')
  CUST=$(grep -oE 'customer account 0x[0-9a-fA-F]{40}' "$T/e2e.log" | head -1 | awk '{print $3}')
  LOGO=$(curl -s "http://127.0.0.1:$INDEXER_PORT/sarraf/$DESK/profile" | jq -r '.profile.logo // empty' | sed -E 's#.*/sarraf-logos/#/sarraf-logos/#')
  # /member/* and /sarraf/*/activity need a read session (private-reads.ts),
  # and sessions are per indexer process: compare the public views here; the
  # private ones derive from the same events (indexer vitest covers them).
  paths+=("/sarraf/$DESK" "/sarraf/$DESK/profile" "/sarraf/$DESK/insurance" ${LOGO:+"$LOGO"})
fi
# JSON is compared canonically (sync cursors dropped); anything else (a logo) by hash.
view() { local f; f=$(mktemp); curl -sf "http://127.0.0.1:$1$2" -o "$f" || { rm -f "$f"; return 0; }
  jq -S 'del(.. | .lastSyncedBlock?, .head?, .headBlock?, .updatedAt?)' "$f" 2>/dev/null || sha256sum < "$f"; rm -f "$f"; }
# The chain keeps moving (a late tx of the e2e can land after the backup), so a
# view is compared only while BOTH indexers report the same synced block, before
# and after the reads; a real restore defect differs on every attempt.
same_head() { local x y; for _ in $(seq 30); do x=$(synced "$INDEXER_PORT"); y=$(synced "$RESTORE_PORT"); [ "$x" = "$y" ] && { echo "$x"; return; }; sleep 1; done; echo none; }
# Handles exist nowhere but in this database: the restored copy must hold them all, retired ones included.
handles() { node -e 'const D = require(process.argv[2]); const db = new D(process.argv[1], { readonly: true });
  console.log(JSON.stringify(db.prepare("SELECT handle, account, retired_at FROM handles ORDER BY handle").all()))' \
  "$1" "$REPO/services/indexer/node_modules/better-sqlite3"; }
H_LIVE=$(handles "$DB"); H_BACK=$(handles "$R/state/indexer-42220.db")
[ "$H_LIVE" = "$H_BACK" ] || fail "restore drill: handles differ ($H_LIVE vs $H_BACK)"
[ "$QUICK" = 1 ] || [ "$(jq length <<<"$H_LIVE")" -gt 0 ] || fail "restore drill: the e2e claimed no handle"
echo "   ✓ $(jq length <<<"$H_LIVE") handle(s) identical in the restored database"
same=0
for p in "${paths[@]}"; do
  ok=0
  for attempt in 1 2 3 4 5; do
    h0=$(same_head); a=$(view "$INDEXER_PORT" "$p"); b=$(view "$RESTORE_PORT" "$p"); h1=$(same_head)
    if [ -n "$a" ] && [ "$a" = "$b" ]; then ok=1; break; fi
    [ "$h0" != none ] && [ "$h0" = "$h1" ] && break   # same head, different state: a real difference
    sleep 2
  done
  if [ "$ok" = 1 ]; then echo "   ✓ $p identical on the restored indexer ($(printf %s "$a" | wc -c) bytes; attempt $attempt)"; same=$((same+1))
  else echo "   ✗ $p differs at block $h1"; diff <(echo "$a") <(echo "$b") | head -10; fail "restore drill: $p"; fi
done
echo "== DRESS REHEARSAL OK ($same indexer views restored identically; logs in $T)"
