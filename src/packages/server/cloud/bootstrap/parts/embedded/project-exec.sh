#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 2 ]; then
  echo "Usage: project-exec <project-id|project-container-name> <command> [args...]" >&2
  exit 2
fi
project="$1"
shift
case "$project" in
  project-*) container="$project" ;;
  *) container="project-$project" ;;
esac
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A separate host runs project containers only with the pinned runtime, and
# an exec's cleanup takes the runtime of the exec's own invocation: pass it.
# The mode is the one project-host reads (its local env file); anything but
# exactly keep-id or separate is refused.
local_env=/etc/cocalc/project-host.local.env
mode=keep-id
if [ -e "$local_env" ]; then
  if [ ! -r "$local_env" ]; then
    echo "project-exec: can't read $local_env to find the runtime uid mode" >&2
    exit 1
  fi
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?COCALC_PROJECT_RUNTIME_UID_MODE=' "$local_env" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    # the value, without the quotes an env file may put around it
    mode="$(printf '%s' "${line#*=}" | tr -d "\"'")"
    [ -n "$mode" ] || mode=keep-id
  fi
fi
case "$mode" in
  keep-id) exec "$SCRIPT_DIR/as-runtime" podman exec "$container" "$@" ;;
  separate)
    exec "$SCRIPT_DIR/as-runtime" podman --runtime __OCI_RUNTIME_PATH__ exec "$container" "$@" ;;
  *)
    echo "project-exec: refused: the runtime uid mode is invalid" >&2
    exit 1 ;;
esac
