#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-pglite}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DATA_BASE_DEFAULT="$SRC_ROOT/data/app"

unset DATA COCALC_ROOT COCALC_DATA_DIR SECRETS COCALC_SECRET_SETTINGS_KEY_PATH
unset COCALC_BAY_STATE_DIR
unset COCALC_LOCAL_PG_ENV_FILE COCALC_LOCAL_PG_SOCKET_DIR
unset CONAT_SERVER COCALC_API_URL COCALC_BEARER_TOKEN COCALC_ACCOUNT_ID
unset COCALC_BROWSER_ID COCALC_PROFILE COCALC_HUB_PASSWORD
export DEBUG="${DEBUG:='cocalc:*,-cocalc:silly:*'}"
export NODE_ENV="${NODE_ENV:=development}"
export NODE_NO_WARNINGS=1
export NODE_OPTIONS='--openssl-legacy-provider --max_old_space_size=8000 --trace-warnings --enable-source-maps --inspect'
export COCALC_PRODUCT=launchpad
unset PGHOST PGUSER PGDATABASE PGDATA PGPASSWORD

DATA_BASE="${DATA_BASE:=$DATA_BASE_DEFAULT}"

case "$MODE" in
  pglite)
    DATA="${DATA:=$DATA_BASE/pglite}"
    mkdir -p "$DATA"
    export DATA="$(realpath "$DATA")"
    export COCALC_DATA_DIR="${COCALC_DATA_DIR:=$DATA}"
    export COCALC_DB=pglite
    export COCALC_PGLITE_DATA_DIR="${COCALC_PGLITE_DATA_DIR:=$DATA/pglite}"
    ;;
  postgres)
    DATA="${DATA:=$DATA_BASE/postgres}"
    mkdir -p "$DATA"
    export DATA
    export DATA="$(realpath "$DATA")"
    export COCALC_DATA_DIR="${COCALC_DATA_DIR:=$DATA}"
    export COCALC_DB=postgres
    export COCALC_LOCAL_POSTGRES=1
    SOCKET_BASE="${XDG_RUNTIME_DIR:-$HOME/.local/share}"
    if command -v sha256sum >/dev/null 2>&1; then
      SOCKET_SUFFIX="$(printf "%s" "$DATA" | sha256sum | cut -c1-8)"
    elif command -v shasum >/dev/null 2>&1; then
      SOCKET_SUFFIX="$(printf "%s" "$DATA" | shasum -a 256 | cut -c1-8)"
    else
      SOCKET_SUFFIX="$(printf "%s" "$DATA" | cksum | awk '{print $1}' | cut -c1-8)"
    fi
    SOCKET_DIR="${COCALC_LOCAL_PG_SOCKET_DIR:-$SOCKET_BASE/cocalc/pg-$SOCKET_SUFFIX}"
    export COCALC_LOCAL_PG_SOCKET_DIR="${COCALC_LOCAL_PG_SOCKET_DIR:=$SOCKET_DIR}"
    export COCALC_LOCAL_PG_ENV_FILE="${COCALC_LOCAL_PG_ENV_FILE:=$COCALC_DATA_DIR/local-postgres.env}"
    export PGHOST="${PGHOST:=$SOCKET_DIR}"
    export PGUSER="${PGUSER:=smc}"
    export PGDATABASE="${PGDATABASE:=smc}"
    ;;
  *)
    echo "usage: $0 [pglite|postgres]" >&2
    exit 2
    ;;
esac

# The hub's persist server keeps its durability records there, as on a bay. It
# refuses to store anything if it is not named, or if others can write to it.
export COCALC_BAY_STATE_DIR="$COCALC_DATA_DIR/state"
[ -L "$COCALC_BAY_STATE_DIR" ] || mkdir -p -m 700 "$COCALC_BAY_STATE_DIR" || true
if [ ! -L "$COCALC_BAY_STATE_DIR" ] && [ -d "$COCALC_BAY_STATE_DIR" ] && [ -O "$COCALC_BAY_STATE_DIR" ]; then
  chmod go-w "$COCALC_BAY_STATE_DIR"
else
  # (left as it is; the persist server refuses it)
  echo "hub: can't store anything in $COCALC_BAY_STATE_DIR, which has to be a folder of ours and not a link" >&2
fi

if [ "${COCALC_HUB_BILLING_WORKER:-0}" = "1" ]; then
  # Only the singleton billing executor (scripts/dev/hub-daemon.sh starts it
  # under its lock), connected to the seed hub's Conat server.
  export CONAT_SERVER="${COCALC_BILLING_WORKER_CONAT_SERVER:?COCALC_BILLING_WORKER_CONAT_SERVER is required}"
  exec cocalc-hub-server --billing-worker --hostname="${HOST:=localhost}"
fi

cocalc-hub-server --all --hostname="${HOST:=localhost}"
