# shellcheck shell=bash
# Shared settings for the qa stack. Sourced by stack.sh / deploy-local.sh.
#
# Topology (qa.dovizir.com, main Caddy is root-owned and routes):
#   /_indexer/* → :4000 indexer      /_rpc → :8545 rpc-guard → :8645 anvil
#   everything else → :3000 our user-level caddy: static SPA, and
#   /_bundler → :4337 Alto (ERC-4337 bundler, EntryPoint v0.6)
# Everything runs as the unprivileged user; state lives in $QA_HOME.

export REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
export QA_HOME="${QA_HOME:-$HOME/dovizir-qa}"
export QA_STATE="$QA_HOME/state" QA_LOGS="$QA_HOME/logs" QA_WWW="$QA_HOME/www"
export QA_DEPLOYMENTS="$QA_HOME/deployments"
export PATH="$HOME/.foundry/bin:$PATH"

export CHAIN_ID=31337                       # the qa chain's OWN id — never a public chain's (Celo is 42220)
export ANVIL_PORT="${ANVIL_PORT:-8645}"     # private: operators + bundler only
export GUARD_PORT="${GUARD_PORT:-8545}"     # public via Caddy /_rpc
export INDEXER_PORT="${INDEXER_PORT:-4000}"
export WEB_PORT="${WEB_PORT:-3000}"
export BUNDLER_PORT="${BUNDLER_PORT:-4337}" # public via the SPA caddy /_bundler
export ANVIL_RPC="http://127.0.0.1:$ANVIL_PORT"
export PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-https://qa.dovizir.com}"

# Anvil's deterministic dev keys (PUBLIC — never use outside a dev chain).
export DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # #0
export SARRAF_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d     # #1 qa sarraf
export MAINTAINER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a # #2
export BUNDLER_EXECUTOR_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97 # #8
export BUNDLER_UTILITY_KEY=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6  # #9
export ENTRYPOINT_V06=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789

mkdir -p "$QA_STATE" "$QA_LOGS" "$QA_WWW" "$QA_DEPLOYMENTS"

# Per-install secrets, generated once, never committed.
if [ ! -f "$QA_HOME/secrets.env" ]; then
  umask 077
  {
    echo "DIRECTORY_PEPPER=$(openssl rand -hex 32)"
    echo "DIRECTORY_ADMIN_TOKEN=$(openssl rand -hex 24)"
  } > "$QA_HOME/secrets.env"
fi
