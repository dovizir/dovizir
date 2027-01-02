#!/usr/bin/env bash
# stack.sh {start|stop|restart|status|rotate} [component]   — PRODUCTION (Celo 42220)
# Components: rpc bundler guard indexer web   (default: all, in that order)
#   rpc      ops/qa/rpc-guard.mjs on :$RPC_PROXY_PORT → $RPC_URL (hides the paid key)
#   bundler  Alto (patched by ops/prod/alto-patch.mjs, unsafe mode) on the private
#            :$BUNDLER_ALTO_PORT, keys from $PROD_SECRETS/{executor,utility}.key
#   guard    ops/prod/bundler-guard.mjs on :$BUNDLER_PORT → Alto: only CB accounts
#            signed by a passkey or plain ECDSA owner, only DovizirPaymaster (or
#            self-paid), only the app's methods, lanes of $BUNDLER_RATE_PER_MIN_KNOWN /
#            _SEND / _READ calls/min fair-shared by client subnet
#            ($BUNDLER_RATE_PER_MIN_IP per client IP), per-sender penalties + in-flight
#            cap + executor breaker (bundler-book.mjs, $PROD_STATE/bundler-guard.json)
#   indexer  services/indexer on :$INDEXER_PORT, db $PROD_STATE/indexer-42220.db
#   web      user-level caddy on :$WEB_PORT: static SPA + /_bundler
# rotate: size-based log rotation (copy+truncate, $LOG_MAX_MB MB, keep $LOG_KEEP);
#   also run at every start. Cron it hourly.
# Mirrors ops/qa/stack.sh; all state under $PROD_HOME (see env.sh).
set -euo pipefail
source "$(dirname "$0")/env.sh"

ALL=(rpc bundler guard indexer web)
pidfile() { echo "$PROD_STATE/$1.pid"; }
running() { local p; p="$(cat "$(pidfile "$1")" 2>/dev/null || true)"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
need_rpc() { [ -n "${RPC_URL:-}" ] || { echo "  $1: RPC_URL unset — put RPC_URL=… in $PROD_SECRETS/env"; return 1; }; }

# Copy-and-truncate keeps working while the component holds the log open
# (every component appends with >>, i.e. O_APPEND).
rotate_logs() {
  local f i max=$((LOG_MAX_MB * 1024 * 1024))
  for f in "$PROD_LOGS"/*.log; do
    [ -f "$f" ] || continue
    [ "$(stat -c %s "$f")" -gt "$max" ] || continue
    for ((i = LOG_KEEP - 1; i >= 1; i--)); do
      [ -f "$f.$i.gz" ] && mv -f "$f.$i.gz" "$f.$((i + 1)).gz"
    done
    rm -f "$f.$((LOG_KEEP + 1)).gz"
    cp "$f" "$f.1" && : > "$f" && gzip -f "$f.1"
    echo "  rotated $(basename "$f")"
  done
}

# Alto logs viem errors whole, "URL: <RPC_URL>" included: cut every URL to
# scheme://host before it reaches bundler.log.
redact_urls() { sed -u -E 's#://[^/" @]*@#://#g; s#((https?|wss?)://[^/?" \\]+)[/?][^" \\]*#\1/…#g'; }

start_one() {
  local c="$1"
  if running "$c"; then echo "  $c already running (pid $(cat "$(pidfile "$c")"))"; return; fi
  case "$c" in
    rpc)
      need_rpc "$c" || return
      # The same allow-list proxy qa uses: reads + signed raw txs only.
      GUARD_PORT="$RPC_PROXY_PORT" UPSTREAM="$RPC_URL" \
        setsid node "$REPO/ops/qa/rpc-guard.mjs" >>"$PROD_LOGS/rpc.log" 2>&1 < /dev/null &
      ;;
    bundler)
      need_rpc "$c" || return
      [ -x "$ALTO_HOME/node_modules/.bin/alto" ] || { echo "  bundler: no Alto at $ALTO_HOME (npm i --prefix $ALTO_HOME @pimlico/alto)"; return; }
      [ "$(cast code "$ENTRYPOINT_V06" --rpc-url "$RPC_URL" 2>/dev/null)" != "0x" ] \
        || { echo "  bundler: no EntryPoint v0.6 on the chain"; return; }
      # Alto 0.0.21 as shipped re-queues every op that fails its 2nd validation
      # (safe mode only: ten flipped low-fee ops then starve the bundler for good,
      # reproduced). Unsafe mode skips that validation, but never run it unpatched.
      node "$REPO/ops/prod/alto-patch.mjs" "$ALTO_HOME" >/dev/null \
        || { echo "  bundler: ops/prod/alto-patch.mjs failed; not starting an unpatched Alto"; return; }
      local ek uk
      ek=$(prod_key executor) && uk=$(prod_key utility) || { echo "  bundler: key files missing/unsafe"; return; }
      # Keys + the paid RPC go to Alto via its ALTO_* env (yargs .env("ALTO")),
      # NOT argv: argv is world-readable through ps / /proc.
      ALTO_EXECUTOR_PRIVATE_KEYS="$ek" ALTO_UTILITY_PRIVATE_KEY="$uk" ALTO_RPC_URL="$RPC_URL" \
        setsid "$ALTO_HOME/node_modules/.bin/alto" \
        --entrypoints "$ENTRYPOINT_V06" --port "$BUNDLER_ALTO_PORT" \
        --safe-mode "$ALTO_SAFE_MODE" --min-entity-stake 0 --min-entity-unstake-delay 0 \
        --block-time 1000 --log-level warn \
        > >(trap '' INT HUP; redact_urls >>"$PROD_LOGS/bundler.log" 2>/dev/null) 2>&1 < /dev/null &
      unset ek uk
      ;;
    guard)
      need_rpc "$c" || return
      local pm
      pm="$(jq -r .paymaster "$PROD_DEPLOYMENTS/$CHAIN_ID.json" 2>/dev/null || true)"
      grep -Eq '^0x[0-9a-fA-F]{40}$' <<<"$pm" || { echo "  guard: no paymaster in $PROD_DEPLOYMENTS/$CHAIN_ID.json"; return; }
      GUARD_PORT="$BUNDLER_PORT" UPSTREAM="http://127.0.0.1:$BUNDLER_ALTO_PORT" RPC_URL="$RPC_URL" PAYMASTER="$pm" \
        CHAIN_ID="$CHAIN_ID" BUNDLER_RATE_PER_MIN_IP="$BUNDLER_RATE_PER_MIN_IP" BUNDLER_RATE_PER_MIN_KNOWN="$BUNDLER_RATE_PER_MIN_KNOWN" \
        BUNDLER_RATE_PER_MIN_SEND="$BUNDLER_RATE_PER_MIN_SEND" BUNDLER_RATE_PER_MIN_READ="$BUNDLER_RATE_PER_MIN_READ" \
        GUARD_STATE="$PROD_STATE/bundler-guard.json" HEALTH_STATE="$HEALTH_STATE" \
        BUNDLER_MAX_INFLIGHT_PER_SENDER="$BUNDLER_MAX_INFLIGHT_PER_SENDER" BUNDLER_PENALTY_LADDER_MIN="$BUNDLER_PENALTY_LADDER_MIN" \
        BUNDLER_BREAKER_REVERTS="$BUNDLER_BREAKER_REVERTS" BUNDLER_BREAKER_WINDOW_MIN="$BUNDLER_BREAKER_WINDOW_MIN" \
        setsid node "$REPO/ops/prod/bundler-guard.mjs" >>"$PROD_LOGS/guard.log" 2>&1 < /dev/null &
      ;;
    indexer)
      need_rpc "$c" || return
      [ -f "$PROD_DEPLOYMENTS/$CHAIN_ID.json" ] || { echo "  indexer: no $PROD_DEPLOYMENTS/$CHAIN_ID.json — copy it from packages/contracts/deployments"; return; }
      (
        set -a; source "$PROD_SECRETS/indexer-secrets.env"; set +a
        cd "$REPO/services/indexer"
        # One db per chain; index from the deploy block, not genesis.
        START_BLOCK="$(cat "$PROD_DEPLOYMENTS/$CHAIN_ID.startblock" 2>/dev/null || echo 0)" \
        RPC_URL="$RPC_URL" CHAIN_ID="$CHAIN_ID" PORT="$INDEXER_PORT" \
        DEPLOYMENTS_DIR="$PROD_DEPLOYMENTS" DB_PATH="$PROD_STATE/indexer-$CHAIN_ID.db" \
        PUSH_SECRETS_FILE="$PROD_SECRETS/indexer-secrets.env" VAPID_SUBJECT="$PROD_ORIGIN" \
        SARRAF_PROFILES_PATH="$PROD_HOME/sarraf-profiles.json" \
        BUNDLER_URL="http://127.0.0.1:$BUNDLER_ALTO_PORT" \
        BUNDLER_EXECUTOR_ADDRESS="$(prod_key_address executor 2>/dev/null)" \
        BUNDLER_UTILITY_ADDRESS="$(prod_key_address utility 2>/dev/null)" \
          exec setsid node_modules/.bin/tsx src/server.ts >>"$PROD_LOGS/indexer.log" 2>&1 < /dev/null
      ) &
      ;;
    web)
      sed -e "s#@WEB_PORT@#$WEB_PORT#; s#@QA_WWW@#$PROD_WWW#; s#@BUNDLER_PORT@#$BUNDLER_PORT#" \
        "$REPO/ops/qa/spa.Caddyfile" > "$PROD_STATE/spa.Caddyfile"
      XDG_DATA_HOME="$PROD_STATE" XDG_CONFIG_HOME="$PROD_STATE" \
        setsid caddy run --config "$PROD_STATE/spa.Caddyfile" --adapter caddyfile \
        >>"$PROD_LOGS/web.log" 2>&1 < /dev/null &
      ;;
    *) echo "unknown component $c"; exit 2 ;;
  esac
  echo $! > "$(pidfile "$c")"
  sleep 1
  if running "$c"; then echo "  $c started (pid $!)"; else echo "  $c FAILED — see $PROD_LOGS/$c.log"; tail -5 "$PROD_LOGS/$c.log"; fi
}

stop_one() {
  local c="$1"
  if running "$c"; then
    local p; p="$(cat "$(pidfile "$c")")"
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
  start)   rotate_logs; for c in "${targets[@]}"; do start_one "$c"; done ;;
  stop)    for ((i=${#targets[@]}-1; i>=0; i--)); do stop_one "${targets[i]}"; done ;;
  restart) for ((i=${#targets[@]}-1; i>=0; i--)); do stop_one "${targets[i]}"; done
           rotate_logs; for c in "${targets[@]}"; do start_one "$c"; done ;;
  status)  for c in "${targets[@]}"; do status_one "$c"; done ;;
  rotate)  rotate_logs ;;
  *) echo "usage: $0 {start|stop|restart|status|rotate} [rpc bundler guard indexer web]"; exit 2 ;;
esac
