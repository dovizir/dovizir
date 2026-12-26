#!/usr/bin/env bash
# stack.sh {start|stop|restart|status} [component]
# Components: anvil guard bundler indexer web   (default: all, in that order)
#
# Survives reboots via crontab:  @reboot  <repo>/ops/qa/stack.sh start
# (the Sept qa stack ran under nohup and died with the Oct reboot).
set -euo pipefail
source "$(dirname "$0")/env.sh"

ALL=(anvil guard bundler indexer web)
pidfile() { echo "$QA_STATE/$1.pid"; }
running() { local p; p="$(cat "$(pidfile "$1")" 2>/dev/null || true)"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }

start_one() {
  local c="$1"
  if [ "$c" = anvil ] && [ "$QA_TARGET" != anvil ]; then echo "  anvil: not used (qa runs on $QA_TARGET)"; return; fi
  if running "$c"; then echo "  $c already running (pid $(cat "$(pidfile "$c")"))"; return; fi
  case "$c" in
    anvil)
      # low L2 fees (0.005 gwei basefee, no minimum tip; Celo itself is 200 gwei — rehearse that with celo-fork-rehearsal.sh) so the paymaster's
      # production fee caps apply unchanged on qa.
      # --state loads on start and dumps on exit; --state-interval guards
      # against an unclean stop (reboot) losing the whole demo world.
      setsid anvil --host 127.0.0.1 --port "$ANVIL_PORT" --chain-id "$CHAIN_ID" \
        --state "$QA_STATE/anvil.json" --state-interval 30 \
        --base-fee 5000000 --no-priority-fee ${ANVIL_EXTRA_ARGS:-} \
        >>"$QA_LOGS/anvil.log" 2>&1 < /dev/null &
      ;;
    guard)
      GUARD_PORT="$GUARD_PORT" UPSTREAM="$ANVIL_RPC" \
        setsid node "$REPO/ops/qa/rpc-guard.mjs" >>"$QA_LOGS/guard.log" 2>&1 < /dev/null &
      ;;
    bundler)
      # Self-hosted Alto (the same bundler production runs). Executor + utility
      # are anvil dev keys (Celo Sepolia: testnet keys from env.sh). Safe mode
      # off: anvil has no tracer, and our paymaster enforces its policy on-chain.
      [ "$(cast code "$ENTRYPOINT_V06" --rpc-url "$ANVIL_RPC" 2>/dev/null)" != "0x" ] \
        || { echo "  bundler: no EntryPoint on the chain — run deploy-v1.sh"; return; }
      setsid "$QA_HOME/alto/node_modules/.bin/alto" \
        --entrypoints "$ENTRYPOINT_V06" --rpc-url "$ANVIL_RPC" --port "$BUNDLER_PORT" \
        --executor-private-keys "$BUNDLER_EXECUTOR_KEY" --utility-private-key "$BUNDLER_UTILITY_KEY" \
        --safe-mode false --min-entity-stake 0 --min-entity-unstake-delay 0 \
        --block-time 1000 --log-level warn \
        >>"$QA_LOGS/bundler.log" 2>&1 < /dev/null &
      ;;
    indexer)
      [ -f "$QA_DEPLOYMENTS/$CHAIN_ID.env" ] || { echo "  indexer: no deployment yet — run deploy-local.sh"; return; }
      (
        set -a; source "$QA_HOME/secrets.env"; set +a
        cd "$REPO/services/indexer"
        # One database per chain (anvil keeps indexer.db); a public chain is
        # indexed from its deploy block, not from genesis.
        START_BLOCK="$(cat "$QA_DEPLOYMENTS/$CHAIN_ID.startblock" 2>/dev/null || echo 0)" \
        RPC_URL="$ANVIL_RPC" CHAIN_ID="$CHAIN_ID" PORT="$INDEXER_PORT" \
        DEPLOYMENTS_DIR="$QA_DEPLOYMENTS" DB_PATH="$QA_STATE/indexer$([ "$CHAIN_ID" = 31337 ] || echo "-$CHAIN_ID").db" \
        PUSH_SECRETS_FILE="$QA_HOME/secrets.env" VAPID_SUBJECT="$PUBLIC_ORIGIN" \
        SARRAF_PROFILES_PATH="$QA_HOME/sarraf-profiles.json" \
          exec setsid node_modules/.bin/tsx src/server.ts >>"$QA_LOGS/indexer.log" 2>&1 < /dev/null
      ) &
      ;;
    web)
      sed -e "s#@WEB_PORT@#$WEB_PORT#; s#@QA_WWW@#$QA_WWW#; s#@BUNDLER_PORT@#$BUNDLER_PORT#; s#@GUARD_PORT@#$GUARD_PORT#; s#@INDEXER_PORT@#$INDEXER_PORT#" \
        "${WEB_CADDY_TEMPLATE:-$REPO/ops/qa/spa.Caddyfile}" > "$QA_STATE/spa.Caddyfile"
      XDG_DATA_HOME="$QA_STATE" XDG_CONFIG_HOME="$QA_STATE" \
        setsid caddy run --config "$QA_STATE/spa.Caddyfile" --adapter caddyfile \
        >>"$QA_LOGS/web.log" 2>&1 < /dev/null &
      ;;
    *) echo "unknown component $c"; exit 2 ;;
  esac
  echo $! > "$(pidfile "$c")"
  sleep 1
  if running "$c"; then echo "  $c started (pid $!)"; else echo "  $c FAILED — see $QA_LOGS/$c.log"; tail -5 "$QA_LOGS/$c.log"; fi
}

stop_one() {
  local c="$1"
  if running "$c"; then
    local p; p="$(cat "$(pidfile "$c")")"
    # setsid made each component its own process group: kill the whole group,
    # so wrappers never leave the child holding the port (the Sept trap).
    kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p"
    for _ in $(seq 1 20); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done
    echo "  $c stopped"
  else
    echo "  $c not running"
  fi
  rm -f "$(pidfile "$c")"
}

status_one() {
  if running "$1"; then echo "  $1: up (pid $(cat "$(pidfile "$1")"))"; else echo "  $1: DOWN"; fi
}

cmd="${1:-status}"; shift || true
targets=("${@:-${ALL[@]}}"); [ $# -eq 0 ] && targets=("${ALL[@]}")
case "$cmd" in
  start)   for c in "${targets[@]}"; do start_one "$c"; done ;;
  stop)    for ((i=${#targets[@]}-1; i>=0; i--)); do stop_one "${targets[i]}"; done ;;
  restart) for ((i=${#targets[@]}-1; i>=0; i--)); do stop_one "${targets[i]}"; done
           for c in "${targets[@]}"; do start_one "$c"; done ;;
  status)  for c in "${targets[@]}"; do status_one "$c"; done ;;
  *) echo "usage: $0 {start|stop|restart|status} [anvil guard bundler indexer web]"; exit 2 ;;
esac
