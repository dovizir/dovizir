#!/usr/bin/env bash
# The same tool: it takes the fork from E2E_RPC and E2E_DEPLOYMENT.
exec "$(dirname "$0")/../approve-business.sh" "$@"
