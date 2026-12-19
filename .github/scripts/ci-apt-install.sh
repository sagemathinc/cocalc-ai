#!/usr/bin/env bash
# Installs the given apt packages on a CI runner, without letting one slow
# mirror fail the job.
#
# - Nothing is downloaded when every package is already installed (the hosted
#   images often ship them).
# - First try: kernel.org's Ubuntu mirror first (ci-apt-mirror.sh; see there
#   for why), with apt's own retries and a time limit per command (2 min
#   update, 3 min install).
# - If that fails or times out (kernel.org's mirror is sometimes the slow one,
#   e.g. Dec 18 2026), the runner's original mirror list is restored and apt
#   tries once more. The job fails only if both tries fail.
#
# Usage: ci-apt-install.sh package...
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 package..." >&2
  exit 2
fi

missing=()
for pkg in "$@"; do
  status=$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true)
  if [ "$status" != "install ok installed" ]; then
    missing+=("$pkg")
  fi
done
if [ "${#missing[@]}" -eq 0 ]; then
  echo "already installed: $*"
  exit 0
fi
echo "to install: ${missing[*]}"

APT_RETRY=(
  -o Acquire::Retries=3
  -o Acquire::http::Timeout=15
  -o Acquire::https::Timeout=15
)

# At most 2 + 3 minutes per try, so both tries (10 minutes) still fit the
# test job's 15-minute limit; a successful install usually takes under one.
try_install() {
  sudo timeout 2m apt-get "${APT_RETRY[@]}" update &&
    sudo timeout 3m apt-get "${APT_RETRY[@]}" install -y "${missing[@]}"
}

mirrors=/etc/apt/apt-mirrors.txt
original=""
if [ -f "$mirrors" ]; then
  original=$(mktemp)
  cp "$mirrors" "$original"
fi

here=$(cd "$(dirname "$0")" && pwd)
if ! "$here/ci-apt-mirror.sh"; then
  echo "rewriting the mirror list failed; trying the runner's own list"
  if [ -n "$original" ]; then sudo cp "$original" "$mirrors"; fi
fi
if try_install; then
  exit 0
fi

echo "apt failed with kernel.org's mirror first; retrying with the runner's own mirror list"
if [ -n "$original" ]; then
  sudo cp "$original" "$mirrors"
  echo "apt mirrors:"
  cat "$mirrors"
fi
try_install
