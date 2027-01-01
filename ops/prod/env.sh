# shellcheck shell=bash
# Shared settings for the PRODUCTION stack (Celo mainnet, chain 42220).
# Sourced by ops/prod/stack.sh and ops/prod/publish-spa.sh.
#
# Topology ($PROD_ORIGIN, default https://app.dovizir.com; the root-owned Caddy
# terminates TLS and routes, see ops/prod/Caddyfile.example):
#   /_rpc       → :8555 rpc proxy (ops/qa/rpc-guard.mjs) → $RPC_URL (paid provider;
#                 its API key stays on the server, never in the SPA bundle)
#   /_indexer/* → :4100 indexer
#   everything else → :3100 user-level caddy: static SPA, and
#                 /_bundler → :4437 Alto (ERC-4337 bundler, EntryPoint v0.6)
# Ports differ from qa (3000/4000/4337/8545/8645) so qa and prod share one box.
#
# Secrets live OUTSIDE the repo in $PROD_SECRETS (default ~/.dovizir-prod, mode 700):
#   env           RPC_URL=https://<paid celo rpc with key>   (required)
#                 PROD_ORIGIN=…  SARRAF_ADDRESSES=0x…,0x…  ALERT_WEBHOOK_URL=…  (optional)
#   executor.key  "<privkey> <address>"   Alto executor (hot, ~50 CELO)   mode 600
#   utility.key   "<privkey> <address>"   Alto utility                    mode 600
# The key files are read only by the bundler start, never exported to the
# environment of anything else and never printed.

export REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
export PROD_HOME="${PROD_HOME:-$HOME/dovizir-prod}"
export PROD_SECRETS="${PROD_SECRETS:-$HOME/.dovizir-prod}"
export PROD_STATE="$PROD_HOME/state" PROD_LOGS="$PROD_HOME/logs" PROD_WWW="$PROD_HOME/www"
export PROD_DEPLOYMENTS="$PROD_HOME/deployments"
export PATH="$HOME/.foundry/bin:$PATH"

if [ -f "$PROD_SECRETS/env" ]; then
  # shellcheck disable=SC1091
  set -a; source "$PROD_SECRETS/env"; set +a
fi

export CHAIN_ID=42220                                  # Celo mainnet
export PROD_ORIGIN="${PROD_ORIGIN:-https://app.dovizir.com}"   # decided 2026-12-19 (dovizir.com stays the landing site)
# Public /_rpc proxy limits (decided 2026-12-19: rate-limit it). Batch calls
# count one each. Per-IP is generous on purpose: Iranian mobile carriers put
# many users behind one CGNAT address. The global ceiling is what protects the
# paid plan: size it to the plan's requests/minute, minus headroom for the
# bundler and indexer, which use RPC_URL directly and are not limited.
export RPC_RATE_PER_MIN_IP="${RPC_RATE_PER_MIN_IP:-1200}"
export RPC_RATE_PER_MIN_GLOBAL="${RPC_RATE_PER_MIN_GLOBAL:-20000}"  # rc4: fair-shared by client /24 (/48)
export RPC_MAX_BATCH="${RPC_MAX_BATCH:-100}"
export RPC_PROXY_PORT="${RPC_PROXY_PORT:-8555}"        # public via root Caddy /_rpc
export INDEXER_PORT="${INDEXER_PORT:-4100}"            # public via root Caddy /_indexer/*
export WEB_PORT="${WEB_PORT:-3100}"                    # root Caddy → here for everything else
export BUNDLER_PORT="${BUNDLER_PORT:-4437}"            # public via the SPA caddy /_bundler (bundler-guard.mjs)
export BUNDLER_ALTO_PORT="${BUNDLER_ALTO_PORT:-4438}"  # Alto itself; private, only the guard calls it
# bundler-guard's budgets, calls/minute (every bundler call costs Alto several
# paid-RPC calls, and /_bundler is outside RPC_RATE_PER_MIN_GLOBAL). rc4: one
# budget per LANE, each fair-shared by client /24 (/48), replacing rc3's single
# BUNDLER_RATE_PER_MIN_GLOBAL bucket that ~5 IPs could drain for everyone:
#   KNOWN  sponsored sends from senders with an op included in the last 7 days
#   SEND   every other send (first-time / self-paid)
#   READ   estimates, receipt polls, status, gas price, chainId, entry points
# Size the SUM to the paid RPC plan (README.md "Bundler and RPC rate limits").
export BUNDLER_RATE_PER_MIN_KNOWN="${BUNDLER_RATE_PER_MIN_KNOWN:-1200}"
export BUNDLER_RATE_PER_MIN_SEND="${BUNDLER_RATE_PER_MIN_SEND:-1200}"
export BUNDLER_RATE_PER_MIN_READ="${BUNDLER_RATE_PER_MIN_READ:-3600}"
# rc3: per client IP (X-Real-IP from the root Caddy; generous for CGNAT, like RPC_RATE_PER_MIN_IP).
export BUNDLER_RATE_PER_MIN_IP="${BUNDLER_RATE_PER_MIN_IP:-1200}"
# rc3 bundler-guard book (ops/prod/bundler-book.mjs), state in $PROD_STATE/bundler-guard.json (0600):
#  - a sender whose op failed at bundling, by its OWN validation (AA2x / bad signature
#    on re-check), is refused for 10 min, then 1 h, then 24 h (strikes remembered 7 days);
#  - at most BUNDLER_MAX_INFLIGHT_PER_SENDER ops of one sender in flight;
#  - breaker: >= BUNDLER_BREAKER_REVERTS reverted bundles in BUNDLER_BREAKER_WINDOW_MIN
#    minutes → only DovizirPaymaster-sponsored ops and senders with an op included in
#    the last 7 days are admitted until the window clears.
export BUNDLER_MAX_INFLIGHT_PER_SENDER="${BUNDLER_MAX_INFLIGHT_PER_SENDER:-4}"
export BUNDLER_PENALTY_LADDER_MIN="${BUNDLER_PENALTY_LADDER_MIN:-10,60,1440}"
export BUNDLER_BREAKER_REVERTS="${BUNDLER_BREAKER_REVERTS:-5}"
export BUNDLER_BREAKER_WINDOW_MIN="${BUNDLER_BREAKER_WINDOW_MIN:-30}"
# health.mjs's state file (the cron line's default); the guard reads its reverted bundles.
export HEALTH_STATE="${HEALTH_STATE:-$PROD_LOGS/health-state.json}"
# health.mjs fast-burn rule (rc3): alert when the executor's balance DROPS by more
# than EXECUTOR_FAST_BURN CELO within EXECUTOR_FAST_BURN_WINDOW_MIN minutes (the
# days-of-burn rule only fires after ~25% of the balance is gone in 24h). A
# reverted bundle costs ~0.056 CELO at 200 gwei, so 2 CELO/h is ~35 of them.
export EXECUTOR_FAST_BURN="${EXECUTOR_FAST_BURN:-2}"
export EXECUTOR_FAST_BURN_WINDOW_MIN="${EXECUTOR_FAST_BURN_WINDOW_MIN:-60}"
export ALTO_HOME="${ALTO_HOME:-$PROD_HOME/alto}"       # npm i @pimlico/alto@0.0.21 there; stack.sh patches it (alto-patch.mjs)
# Safe mode OFF (2026-12-25, branch fix/v1-paymaster-reputation):
#  - Alto 0.0.21's safe mode rejects EVERY EntryPoint v0.6 op (SafeValidator.js
#    runs the v0.7 tracer on v0.6 simulateValidation): a launch-day outage;
#  - unsafe mode has no reputation manager (cli/setupServer.js: NullReputationManager),
#    so no flipped validation can get DovizirPaymaster throttled or banned;
#  - what safe mode did for strangers' entities, bundler-guard.mjs does instead.
# Do not turn it on without re-running ops/prod/reputation-repro.sh.
export ALTO_SAFE_MODE="${ALTO_SAFE_MODE:-false}"
export ENTRYPOINT_V06=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789
export SARRAF_ADDRESSES="${SARRAF_ADDRESSES:-}"        # baked into the SPA; may be empty
export LOG_MAX_MB="${LOG_MAX_MB:-50}" LOG_KEEP="${LOG_KEEP:-5}"

umask 077
mkdir -p "$PROD_STATE" "$PROD_LOGS" "$PROD_DEPLOYMENTS"
umask 022
mkdir -p "$PROD_WWW"

# Per-install indexer secrets, generated once, never committed. BACK THIS FILE UP
# off the box: the pepper keys the phone/email directory; losing it orphans it.
if [ ! -f "$PROD_SECRETS/indexer-secrets.env" ]; then
  ( umask 077; mkdir -p "$PROD_SECRETS"
    { echo "DIRECTORY_PEPPER=$(openssl rand -hex 32)"
      echo "DIRECTORY_ADMIN_TOKEN=$(openssl rand -hex 24)"; } > "$PROD_SECRETS/indexer-secrets.env" )
fi
# TOMAN_DATA_KEY encrypts checked names and shared cards at rest, and keys the
# tracking-code hashes the toman escrow stores. Added later: appended once to
# older installs. Losing it makes every stored name unreadable.
# TOMAN_KEEPER_KEY (optional, never generated here): the toman keeper's own EOA
# key (draws judges, settles timeouts; docs/design/toman-escrow.md). Add it by
# hand once the address holds gas coin; without it the keeper stays off.
if ! grep -q '^TOMAN_DATA_KEY=' "$PROD_SECRETS/indexer-secrets.env"; then
  # A hand-edited file may lack its last newline: never glue the key onto (and so
  # corrupt) the secret on the last line.
  ( umask 077; [ -z "$(tail -c1 "$PROD_SECRETS/indexer-secrets.env" 2>/dev/null)" ] || echo >> "$PROD_SECRETS/indexer-secrets.env"
    echo "TOMAN_DATA_KEY=$(openssl rand -hex 32)" >> "$PROD_SECRETS/indexer-secrets.env" )
fi
# SARRAF_REQUEST_KEY encrypts what people send through the public /ask form (city,
# sarraf, contacts). Kept apart from TOMAN_DATA_KEY. Added later: appended once.
if ! grep -q '^SARRAF_REQUEST_KEY=' "$PROD_SECRETS/indexer-secrets.env"; then
  ( umask 077; [ -z "$(tail -c1 "$PROD_SECRETS/indexer-secrets.env" 2>/dev/null)" ] || echo >> "$PROD_SECRETS/indexer-secrets.env"
    echo "SARRAF_REQUEST_KEY=$(openssl rand -hex 32)" >> "$PROD_SECRETS/indexer-secrets.env" )
fi

# SEAL_OPENER_KEY owns the smart account that opens sealed payments
# (docs/design/sealed-pay.md). It holds no money and can send a payment only to
# the account it was sealed for, or back. Its address: ops/prod/seal-opener.mjs.
if ! grep -q '^SEAL_OPENER_KEY=' "$PROD_SECRETS/indexer-secrets.env"; then
  ( umask 077; [ -z "$(tail -c1 "$PROD_SECRETS/indexer-secrets.env" 2>/dev/null)" ] || echo >> "$PROD_SECRETS/indexer-secrets.env"
    echo "SEAL_OPENER_KEY=0x$(openssl rand -hex 32)" >> "$PROD_SECRETS/indexer-secrets.env" )
fi

# prod_key <executor|utility> → prints the private key (field 1). Refuses a key
# file readable by anyone but the owner. Only ever used inside $(…) for Alto.
prod_key() {
  local f="$PROD_SECRETS/$1.key" mode
  [ -f "$f" ] || { echo "missing $f" >&2; return 1; }
  mode=$(stat -c %a "$f")
  [ "$mode" = 600 ] || [ "$mode" = 400 ] || { echo "$f has mode $mode; chmod 600 it" >&2; return 1; }
  awk 'NR==1{print $1}' "$f"
}
prod_key_address() { awk 'NR==1{print $2}' "$PROD_SECRETS/$1.key"; }
