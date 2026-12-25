# shellcheck shell=bash
# The DEMO profile: every finished feature switched on, on a QA-style stack of
# its own. Opt-in: only ops/demo/demo.sh sources this; ops/qa, ops/prod and a
# plain app build keep every flag off. Every value can be overridden from the
# caller's environment.

# --- features ---------------------------------------------------------------
export NEXT_PUBLIC_FEATURE_COURIER=1          # app: offline-signed courier notes
export FEATURE_SHOP_CASH_IN=1                 # indexer: /cashin/*
export NEXT_PUBLIC_FEATURE_SHOP_CASH_IN=1     # app: shop cash-in screens
export INDEXER_ENABLE_NOTES=1                 # indexer: /serials (POST is unauthenticated storage)
# Web push needs no flag: the indexer generates a throwaway VAPID pair on first
# start into $QA_HOME/secrets.env (outside the repo, mode 600).
# NOT switched on: INDEXER_ENABLE_P2P (those routes trust an unsigned ?as= and
# the Escrow contract is not deployed). See README.md "Not switched on".
unset INDEXER_ENABLE_P2P

# --- a stack of its own (never ~/dovizir-qa or qa's ports by default) --------
export QA_HOME="${DEMO_HOME:-$HOME/dovizir-demo}"
export WEB_PORT="${WEB_PORT:-36000}"
export INDEXER_PORT="${INDEXER_PORT:-36001}"
export GUARD_PORT="${GUARD_PORT:-36002}"
export ANVIL_PORT="${ANVIL_PORT:-36003}"
export BUNDLER_PORT="${BUNDLER_PORT:-36004}"
# The origin phones open. Passkeys, camera and push need HTTPS (or localhost).
export PUBLIC_ORIGIN="${DEMO_ORIGIN:-http://localhost:$WEB_PORT}"
# One origin serves the app, /_rpc, /_indexer and /_bundler.
export WEB_CADDY_TEMPLATE="${WEB_CADDY_TEMPLATE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/spa.Caddyfile}"

# --- the local chain ---------------------------------------------------------
# No time-warp: chain time must stay wall-clock time, because offline notes and
# cash-in orders carry deadlines taken from the phone's clock. So the 7-day
# backing average is shortened instead (Celo Sepolia: 15 min, ops/qa/env.sh),
# and anvil mines every second.
if [ "${QA_TARGET:-anvil}" = anvil ]; then
  export TWAB_WINDOW="${TWAB_WINDOW:-120}"
  export ANVIL_EXTRA_ARGS="${ANVIL_EXTRA_ARGS:---block-time 1}"
fi
