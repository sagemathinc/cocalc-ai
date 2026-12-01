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
# Whose podman runs the containers: the runtime user named in the root-owned
# identity record bootstrap.py writes after installing this helper, read by
# the same closed grammar as the daemon's: one line, its newline, then EOF.
record=__IDENTITY_PATH__
if [ -L "$record" ] || [ ! -f "$record" ]; then
  echo "project-exec: $record is missing; reconcile the host's helpers" >&2
  exit 1
fi
if [ "$(/usr/bin/stat -c '%u %a' -- "$record")" != "0 644" ]; then
  echo "project-exec: refused: $record is not root's with mode 0644" >&2
  exit 1
fi
# bytes, not characters, for the length check and the patterns below
LC_ALL=C
malformed() {
  echo "project-exec: refused: $record is malformed or names another helper" >&2
  exit 1
}
size="$(/usr/bin/stat -c %s -- "$record")"
[ "$size" -ge 1 ] && [ "$size" -le 512 ] || malformed
# exactly one newline, and it is the last byte
[ "$(LC_ALL=C /usr/bin/tr -cd '\n' < "$record" | /usr/bin/wc -c)" = 1 ] || malformed
[ "$(/usr/bin/tail -c 1 -- "$record" | /usr/bin/od -An -tx1 | /usr/bin/tr -d ' \n')" = 0a ] || malformed
line=""
IFS= read -r line < "$record" || malformed
[ "${#line}" = "$((size - 1))" ] || malformed
re='^v2 ([a-z_][a-z0-9_-]{0,31}) (0|[1-9][0-9]{0,9}) (0|[1-9][0-9]{0,9}) ([^ ]+) [0-9a-f]{64}$'
[[ "$line" =~ $re ]] || malformed
[ "${BASH_REMATCH[4]}" = __PROJECT_EXEC_PATH__ ] || malformed
runtime_user="${BASH_REMATCH[1]}"
runtime_uid="${BASH_REMATCH[2]}"
runtime_gid="${BASH_REMATCH[3]}"
(( runtime_uid <= 4294967294 && runtime_gid <= 4294967294 )) || malformed
# the name must still be that uid and gid: no passwd change since bootstrap
# wrote the record
if [ "$(/usr/bin/id -u -- "$runtime_user" 2>/dev/null)" != "$runtime_uid" ] ||
  [ "$(/usr/bin/id -g -- "$runtime_user" 2>/dev/null)" != "$runtime_gid" ]; then
  echo "project-exec: refused: $runtime_user is no longer uid $runtime_uid gid $runtime_gid; reconcile the host's helpers" >&2
  exit 1
fi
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
  keep-id) runtime=() ;;
  separate) runtime=(--runtime __OCI_RUNTIME_PATH__) ;;
  *)
    echo "project-exec: refused: the runtime uid mode is invalid" >&2
    exit 1 ;;
esac
# The managed podman with the environment bootstrap gives project-host's own
# podman calls (fixed paths, nothing from the caller's PATH or HOME); a
# keep-id host without the managed runtime uses the system podman.
runtime_current=/opt/cocalc/container-runtime/current
runtime_dir="/mnt/cocalc/data/tmp/cocalc-podman-runtime-$runtime_uid"
run=(/usr/bin/env
  "XDG_RUNTIME_DIR=$runtime_dir"
  "COCALC_PODMAN_RUNTIME_DIR=$runtime_dir"
  CONTAINERS_CGROUP_MANAGER=cgroupfs)
if [ -x "$runtime_current/bin/podman" ]; then
  run+=("PATH=$runtime_current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    "CONTAINERS_CONF_OVERRIDE=$runtime_current/etc/containers/containers.conf"
    "$runtime_current/bin/podman")
elif [ "$mode" = keep-id ] && [ -x /usr/bin/podman ]; then
  run+=(PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /usr/bin/podman)
else
  echo "project-exec: refused: the managed podman ($runtime_current/bin/podman) is missing" >&2
  exit 1
fi
# the runtime user can't always enter the caller's working directory
cd /
if [ "$(/usr/bin/id -u)" = "$runtime_uid" ]; then
  if [ "$(/usr/bin/id -g)" != "$runtime_gid" ]; then
    echo "project-exec: refused: running as uid $runtime_uid but not gid $runtime_gid" >&2
    exit 1
  fi
  exec "${run[@]}" "${runtime[@]}" exec "$container" "$@"
fi
exec /usr/bin/sudo -H -u "$runtime_user" -- "${run[@]}" "${runtime[@]}" exec "$container" "$@"
