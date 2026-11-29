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
# The mode is read the way project-host reads it (daemon.ts parseEnvFile):
# project-host.env, then project-host.local.env, which wins; in each, every
# line trimmed, comments and lines without "=" skipped, the key and the value
# trimmed, one pair of outer quotes removed, and the last assignment wins. A
# line that mentions the key must be printable ASCII (tab and CR allowed). An
# env file that exists but can't be read refuses, so does a line breaking that
# rule, and so does any mode but exactly keep-id or separate (an empty value
# is keep-id). project-host takes its mode from these files only, by the same
# rules (project-runner's runtimeUidModeFromEnvFiles).
base_env=/etc/cocalc/project-host.env
local_env=/etc/cocalc/project-host.local.env
mode=keep-id
for env_file in "$base_env" "$local_env"; do
  [ -e "$env_file" ] || continue
  if [ ! -r "$env_file" ]; then
    echo "project-exec: can't read $env_file to find the runtime uid mode" >&2
    exit 1
  fi
  # C locale, one awk: the byte class and the trim don't depend on either
  found="$(LC_ALL=C /usr/bin/awk -v q="'" '
    function trim(s) { sub(/^[ \t\r\v\f]+/, "", s); sub(/[ \t\r\v\f]+$/, "", s); return s }
    index($0, "COCALC_PROJECT_RUNTIME_UID_MODE") > 0 && $0 ~ /[^\t\r -~]/ { bad = 1 }
    {
      line = trim($0)
      if (line == "" || substr(line, 1, 1) == "#") next
      eq = index(line, "=")
      if (eq == 0) next
      if (trim(substr(line, 1, eq - 1)) != "COCALC_PROJECT_RUNTIME_UID_MODE") next
      v = trim(substr(line, eq + 1))
      first = substr(v, 1, 1); last = substr(v, length(v), 1)
      if (length(v) >= 1 && ((first == "\"" && last == "\"") || (first == q && last == q)))
        v = substr(v, 2, length(v) - 2)
      value = v; set = 1
    }
    END { if (bad) printf "bad"; else if (set) printf "set:%s", value }
  ' "$env_file")"
  if [ "$found" = bad ]; then
    echo "project-exec: refused: $env_file sets the runtime uid mode on a line that is not printable ASCII" >&2
    exit 1
  fi
  if [ -n "$found" ]; then
    mode="${found#set:}"
    [ -n "$mode" ] || mode=keep-id
  fi
done
case "$mode" in
  keep-id) exec "$SCRIPT_DIR/as-runtime" podman exec "$container" "$@" ;;
  separate)
    exec "$SCRIPT_DIR/as-runtime" podman --runtime __OCI_RUNTIME_PATH__ exec "$container" "$@" ;;
  *)
    echo "project-exec: refused: the runtime uid mode is invalid" >&2
    exit 1 ;;
esac
