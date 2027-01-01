#!/usr/bin/env bash
# reputation-repro.sh: can a griefer get DovizirPaymaster throttled or banned by
# our own Alto? Runs a REAL Alto (0.0.21, SAFE MODE, the exact flags
# ops/prod/stack.sh uses) against a local anvil fork of Celo mainnet with the
# real EntryPoint v0.6 and Coinbase Smart Wallet factory, deploys this branch's
# DeployV1, and drives every flippable-validation attack through it
# (ops/prod/reputation-repro.mjs), printing Alto's own reputation for the
# paymaster (debug_bundler_dumpReputation) after each one.
#
#   ops/prod/reputation-repro.sh [scenario…]    (default: all; see the .mjs)
#   MIN_ENTITY_STAKE=1 ops/prod/reputation-repro.sh second-validation
#       … the same with a non-zero --min-entity-stake instead of production's 0/0
#   SAFE_MODE=false ALTO_PATCHES=1 ops/prod/reputation-repro.sh starvation same-block quota
#       … production as fixed: unsafe mode (no reputation manager) + alto-patch.mjs
#   PROD_TOPOLOGY=1 ops/prod/reputation-repro.sh second-validation same-block quota starvation recovery-cancel
#       … production AS CONFIGURED (the release gate): env.sh's ALTO_SAFE_MODE,
#         alto-patch.mjs, and the attackers' ops sent through ops/prod/bundler-guard.mjs
#         on $BPORT with Alto private on $BAPORT. Exits 1 unless an honest op is
#         still sponsored and included after every attack, and unless the guard
#         refused every op of erc1271-owner (always run in this mode: a
#         stranger's CSW whose owner contract answers ERC-1271 by timestamp),
#         unless penalty-breaker passes, and (rc4) unless the flood scenario
#         (N client IPs, one /24 and spread, flooding every rate lane) never
#         refused the honest member's calls.
#
# Fork-only: anvil's PUBLIC dev keys, throwaway dirs, private ports (never the
# qa 3000/4000/4337/8545/8645 nor prod 3100/4100/4437/8555). anvil >= 1.x runs
# Alto's JS tracer, so safe mode works on the fork. --enable-debug-endpoints is
# added ONLY to read the reputation table and to bundle on demand; it does not
# change how reputation is counted.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="$REPO/packages/contracts"
export PATH="$HOME/.foundry/bin:$PATH"
FORK_URL="${FORK_URL:-https://forno.celo.org}"
APORT="${APORT:-18791}" BPORT="${BPORT:-19437}" BAPORT="${BAPORT:-19438}"
if [ "${PROD_TOPOLOGY:-0}" = 1 ]; then
  SAFE_MODE="$(bash -c 'export PROD_HOME="$(mktemp -d)"; export PROD_SECRETS="$PROD_HOME/secrets"; source "$1/ops/prod/env.sh" >/dev/null 2>&1; echo "$ALTO_SAFE_MODE"; rm -rf "$PROD_HOME"' _ "$REPO")"; ALTO_PATCHES=1
  [ -z "${ALTO_V06_TRACER_FIX:-}" ] || { echo "PROD_TOPOLOGY=1 runs production's Alto: no ALTO_V06_TRACER_FIX"; exit 1; }
fi
MIN_ENTITY_STAKE="${MIN_ENTITY_STAKE:-0}" MIN_ENTITY_UNSTAKE_DELAY="${MIN_ENTITY_UNSTAKE_DELAY:-0}"
for p in $APORT $BPORT $BAPORT; do
  case $p in 3000|4000|4337|8545|8645|3100|4100|4437|8555) echo "refusing qa/prod port $p"; exit 1;; esac
  ! ss -ltn "( sport = :$p )" | grep -q LISTEN || { echo "port $p busy"; exit 1; }
done
for f in json env startblock; do
  [ ! -e "$C/deployments/42220.$f" ] || { echo "refusing: $C/deployments/42220.$f exists (a REAL deployment?)"; exit 1; }
done
unset PRIVATE_KEY ETH_KEYSTORE ETH_PASSWORD

T="${REPRO_DIR:-$(mktemp -d -t dovizir-reputation.XXXX)}"
ALTO_HOME="${ALTO_HOME:-$T/alto}"
RPC="http://127.0.0.1:$APORT" BUNDLER="http://127.0.0.1:$BPORT"
BASE_FEE=200000000000   # Celo mainnet's base fee (dress-rehearsal.sh)

# anvil's PUBLIC dev keys (#0 deployer, #1 sarraf, #2 maintainer, #3 bystander, #8/#9 Alto)
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
SARRAF_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
MAINTAINER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
BYSTANDER_KEY=0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6
EXECUTOR_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97
UTILITY_KEY=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6
MAINTAINER=$(cast wallet address "$MAINTAINER_KEY"); SARRAF=$(cast wallet address "$SARRAF_KEY")
MESH=0xf10e161027410128e63e75d0200fb6d34b2db243   # holds real Celo USDT liquidity
USDT=0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e
EP=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789

cleanup() {
  set +e
  [ -n "${ALTO_PID:-}" ] && kill "$ALTO_PID" 2>/dev/null
  [ -n "${GUARD_PID:-}" ] && kill "$GUARD_PID" 2>/dev/null; [ -f "$T/guard.pid" ] && kill "$(cat "$T/guard.pid")" 2>/dev/null
  [ -n "${PIN_PID:-}" ] && kill "$PIN_PID" 2>/dev/null
  [ -n "${ANVIL_PID:-}" ] && kill "$ANVIL_PID" 2>/dev/null
  for f in json env startblock; do rm -f "$C/deployments/42220.$f"; done
  rm -rf "$C/broadcast/DeployV1.s.sol/42220" "$C/cache/DeployV1.s.sol/42220"
  echo "(logs kept in $T)"
}
trap cleanup EXIT

echo "== 1. fork Celo mainnet → $RPC (block time 1 s, base fee held at 200 gwei)"
anvil --fork-url "$FORK_URL" --port "$APORT" --block-time 1 --base-fee "$BASE_FEE" --silent > "$T/anvil.log" 2>&1 & ANVIL_PID=$!
for _ in $(seq 90); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
[ "$(cast chain-id --rpc-url "$RPC")" = 42220 ] || { echo "fork is not chain 42220"; exit 1; }
( while kill -0 "$ANVIL_PID" 2>/dev/null; do
    cast rpc anvil_setNextBlockBaseFeePerGas "$BASE_FEE" --rpc-url "$RPC" >/dev/null 2>&1; sleep 0.4
  done ) & PIN_PID=$!

echo "== 2. DeployV1 (this branch, production parameters for Celo)"
mkdir -p "$C/deployments"
(cd "$C" && PRIVATE_KEY="$DEPLOYER_KEY" MAINTAINER="$MAINTAINER" BUSINESS_APPROVER="$SARRAF" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC" --broadcast --slow > "$T/deploy.log" 2>&1) || { tail -30 "$T/deploy.log"; exit 1; }
mkdir -p "$T/deployments"; mv "$C/deployments/42220.json" "$C/deployments/42220.env" "$T/deployments/"
rm -f "$C/deployments/42220.startblock"; rm -rf "$C/broadcast/DeployV1.s.sol/42220" "$C/cache/DeployV1.s.sol/42220"
DEP="$T/deployments/42220.json"; dep() { jq -r ".$1" "$DEP"; }
PM=$(dep paymaster); POOL=$(dep reservePool); REG=$(dep sarrafRegistry)
echo "   paymaster $PM"

echo "== 3. maintainer stake + deposit; sarraf certified with REAL USDT"
cast send "$PM" "addStake(uint32)" 86400 --value 100ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
cast send "$PM" "deposit()" --value 100ether --private-key "$MAINTAINER_KEY" --rpc-url "$RPC" >/dev/null
# The sarraf's own tank pays its members' gas. (anvil's public dev addresses
# carry EIP-7702 code on real Celo: clear the sarraf's on the fork first.)
cast rpc anvil_setCode "$(cast wallet address "$SARRAF_KEY")" 0x --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$(cast wallet address "$SARRAF_KEY")" 0x3635C9ADC5DEA00000 --rpc-url "$RPC" >/dev/null
cast send "$PM" "depositFor(address)" "$(cast wallet address "$SARRAF_KEY")" --value 500ether --private-key "$SARRAF_KEY" --rpc-url "$RPC" >/dev/null
cast rpc anvil_impersonateAccount "$MESH" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$MESH" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null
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

echo "== 4. Alto 0.0.21 (safe mode ${SAFE_MODE:-true}, prod flags, min-entity-stake $MIN_ENTITY_STAKE / unstake-delay $MIN_ENTITY_UNSTAKE_DELAY, v0.6 tracer fix ${ALTO_V06_TRACER_FIX:-0}) → $BUNDLER"
if [ ! -x "$ALTO_HOME/node_modules/.bin/alto" ]; then
  npm i --silent --prefix "$ALTO_HOME" "@pimlico/alto@0.0.21" > "$T/alto-install.log" 2>&1 || { tail "$T/alto-install.log"; exit 1; }
fi
grep -q '"version": "0.0.21"' "$ALTO_HOME/node_modules/@pimlico/alto/package.json" || { echo "Alto at $ALTO_HOME is not 0.0.21"; exit 1; }
# ALTO_V06_TRACER_FIX=1: run a COPY of Alto with the one-line v0.6 tracer fix
# (SafeValidator.js imports BundlerCollectorTracerV07, whose depth-3 offsets
# assume the v0.7 PimlicoSimulations wrapper, and uses it for v0.6 too: as
# shipped, safe mode rejects EVERY v0.6 op with a raw-hex error). This is the
# only way to see what Alto's reputation code would do with our paymaster.
ALTO_SRC="$ALTO_HOME"
if [ "${ALTO_V06_TRACER_FIX:-0}" = 1 ]; then
  rm -rf "$T/alto-v06fix"; cp -a "$ALTO_HOME" "$T/alto-v06fix"; ALTO_HOME="$T/alto-v06fix"
  SV="$ALTO_HOME/node_modules/@pimlico/alto/esm/rpc/validation/SafeValidator.js"
  python3 -I - "$SV" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
imp = 'import { bundlerCollectorTracer } from "./BundlerCollectorTracerV07.js";'
assert imp in s
s = s.replace(imp, imp + '\nimport { bundlerCollectorTracer as bundlerCollectorTracerV06 } from "./BundlerCollectorTracerV06.js";')
i = s.index("async getValidationResultWithTracerV06"); j = s.index("tracer: bundlerCollectorTracer,", i)
s = s[:j] + "tracer: bundlerCollectorTracerV06," + s[j + len("tracer: bundlerCollectorTracer,"):]
open(p, "w").write(s)
PY
  # Observability only: Alto lets opsSeen go NEGATIVE (decreaseSeen has no
  # floor, and an op that fails the 2nd validation is put back in the mempool
  # and re-validated, and decremented, every tick); dumpReputation then dies
  # serialising -1n. The patched dump writes the raw table to a file and
  # returns it clamped at 0. No counting logic is touched.
  DR="$ALTO_HOME/node_modules/@pimlico/alto/esm/rpc/methods/debug_bundler_dumpReputation.js"
  python3 -I - "$DR" "$T/reputation-raw.json" <<'PY'
import sys
p, out = sys.argv[1], sys.argv[2]; s = open(p).read()
old = "return rpcHandler.reputationManager.dumpReputations(entryPoint);"
assert old in s
s = s.replace(old, "const raw = rpcHandler.reputationManager.dumpReputations(entryPoint); "
  "(await import('node:fs')).writeFileSync(%r, JSON.stringify(raw, (_, v) => typeof v === 'bigint' ? v.toString() : v)); "
  "return raw.map((e) => ({ ...e, opsSeen: e.opsSeen < 0n ? 0n : e.opsSeen }));" % out)
s = s.replace("handler: ({ rpcHandler, params }) =>", "handler: async ({ rpcHandler, params }) =>")
open(p, "w").write(s)
PY
  export REPUTATION_RAW="$T/reputation-raw.json"
  echo "   Alto copy with the v0.6 tracer fix: $ALTO_HOME"
fi
# ALTO_PATCHES=1: apply ops/prod/alto-patch.mjs (what production runs) to a copy.
if [ "${ALTO_PATCHES:-0}" = 1 ]; then
  [ "$ALTO_HOME" = "$ALTO_SRC" ] && { rm -rf "$T/alto-patched"; cp -a "$ALTO_HOME" "$T/alto-patched"; ALTO_HOME="$T/alto-patched"; }
  node "$REPO/ops/prod/alto-patch.mjs" "$ALTO_HOME" | sed 's/^/   /'
fi
QA_HOME="$(dirname "$ALTO_SRC")" ANVIL_RPC="$RPC" BUNDLER_UTILITY_KEY="$UTILITY_KEY" DEPLOYER_KEY="$DEPLOYER_KEY" \
  node "$REPO/ops/qa/alto-sims.mjs" > "$T/sims.log" 2>&1 || { tail -5 "$T/sims.log"; exit 1; }
# PROD_TOPOLOGY=1: Alto on the private $BAPORT behind bundler-guard on $BPORT
# (stack.sh's layout); the attacks' ops go through the guard, the harness's own
# debug_* calls (reputation dump, manual bundling) go to Alto directly.
ALTO_PORT="$BPORT"; [ "${PROD_TOPOLOGY:-0}" = 1 ] && ALTO_PORT="$BAPORT"
ALTO_EXECUTOR_PRIVATE_KEYS="$EXECUTOR_KEY" ALTO_UTILITY_PRIVATE_KEY="$UTILITY_KEY" ALTO_RPC_URL="$RPC" \
  "$ALTO_HOME/node_modules/.bin/alto" \
  --entrypoints "$EP" --port "$ALTO_PORT" \
  --safe-mode "${SAFE_MODE:-true}" --min-entity-stake "$MIN_ENTITY_STAKE" --min-entity-unstake-delay "$MIN_ENTITY_UNSTAKE_DELAY" \
  --block-time 1000 --log-level info --enable-debug-endpoints true \
  > "$T/alto.log" 2>&1 & ALTO_PID=$!
BUNDLER_ADMIN="http://127.0.0.1:$ALTO_PORT"
if [ "${PROD_TOPOLOGY:-0}" = 1 ]; then
  # The guard with production's env.sh settings (rate limits, penalty ladder,
  # in-flight cap, breaker) and a state file; $T/guard-restart.sh [fresh|keep]
  # restarts it (the penalty-breaker scenario checks the state survives).
  GUARD_STATE="$T/bundler-guard.json"
  cat > "$T/guard-restart.sh" <<EOF
#!/usr/bin/env bash
set -e
# env.sh for its bundler settings only: a throwaway PROD_HOME/PROD_SECRETS (never the real ones).
export PROD_HOME="$T/envsh-home" PROD_SECRETS="$T/envsh-secrets"
source "$REPO/ops/prod/env.sh" >/dev/null 2>&1
[ -f "$T/guard.pid" ] && kill "\$(cat "$T/guard.pid")" 2>/dev/null || true
for _ in \$(seq 40); do ss -ltn "( sport = :$BPORT )" | grep -q LISTEN || break; sleep 0.25; done
[ "\${1:-keep}" = fresh ] && rm -f "$GUARD_STATE"
GUARD_PORT="$BPORT" UPSTREAM="$BUNDLER_ADMIN" RPC_URL="$RPC" PAYMASTER="$PM" GUARD_STATE="$GUARD_STATE" \\
  BUNDLER_RATE_PER_MIN_IP="\$BUNDLER_RATE_PER_MIN_IP" BUNDLER_RATE_PER_MIN_KNOWN="\$BUNDLER_RATE_PER_MIN_KNOWN" \\
  BUNDLER_RATE_PER_MIN_SEND="\$BUNDLER_RATE_PER_MIN_SEND" BUNDLER_RATE_PER_MIN_READ="\$BUNDLER_RATE_PER_MIN_READ" \\
  BUNDLER_MAX_INFLIGHT_PER_SENDER="\$BUNDLER_MAX_INFLIGHT_PER_SENDER" BUNDLER_PENALTY_LADDER_MIN="\$BUNDLER_PENALTY_LADDER_MIN" \\
  BUNDLER_BREAKER_REVERTS="\$BUNDLER_BREAKER_REVERTS" BUNDLER_BREAKER_WINDOW_MIN="\$BUNDLER_BREAKER_WINDOW_MIN" \\
  setsid node "$REPO/ops/prod/bundler-guard.mjs" >> "$T/guard.log" 2>&1 < /dev/null &
echo \$! > "$T/guard.pid"
EOF
  chmod +x "$T/guard-restart.sh"
  "$T/guard-restart.sh" fresh; GUARD_PID=$(cat "$T/guard.pid")
  echo "   PRODUCTION TOPOLOGY: attackers -> bundler-guard :$BPORT -> Alto 127.0.0.1:$BAPORT (safe mode $SAFE_MODE, patched)"
  echo "   ! repro-only Alto flags: --enable-debug-endpoints true, --log-level info (the harness's reputation dump and"
  echo "   !   manual bundling, on the private port only; the guard refuses debug_* on the attackers' side)"
fi
jrpc() { curl -sf -X POST -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}" "$BUNDLER"; }
for _ in $(seq 120); do jrpc eth_supportedEntryPoints >/dev/null 2>&1 && break; sleep 1; done
jrpc eth_supportedEntryPoints >/dev/null || { tail -30 "$T/alto.log"; tail -5 "$T/guard.log" 2>/dev/null; exit 1; }
if [ "${PROD_TOPOLOGY:-0}" = 1 ]; then
  jrpc debug_bundler_dumpMempool "[\"$EP\"]" | jq -e '.error.message | test("not available")' >/dev/null \
    || { echo "the guard forwarded debug_*: not production's topology"; exit 1; }
fi

if [ "${HOLD:-0}" = 1 ]; then
  printf 'DEP=%s RPC=%s BUNDLER=%s REPUTATION_RAW=%s\n' "$DEP" "$RPC" "$BUNDLER" "${REPUTATION_RAW:-}" > "$T/env"
  echo "   HOLD=1: stack up (env in $T/env); Ctrl-C to tear down"; while true; do sleep 3600; done
fi
echo "== 5. attacks"
REPUTATION_RAW="${REPUTATION_RAW:-}" DEP="$DEP" RPC="$RPC" BUNDLER="$BUNDLER" BUNDLER_ADMIN="$BUNDLER_ADMIN" \
  GUARD_STATE="${GUARD_STATE:-}" GUARD_RESTART="$([ "${PROD_TOPOLOGY:-0}" = 1 ] && echo "$T/guard-restart.sh")" REQUIRE_HONEST="${PROD_TOPOLOGY:-0}" SARRAF_KEY="$SARRAF_KEY" DEPLOYER_KEY="$DEPLOYER_KEY" BYSTANDER_KEY="$BYSTANDER_KEY" \
  "$REPO/services/indexer/node_modules/.bin/tsx" "$REPO/ops/prod/reputation-repro.mjs" "$@" 2>&1 | tee "$T/repro.log"
exit "${PIPESTATUS[0]}"
