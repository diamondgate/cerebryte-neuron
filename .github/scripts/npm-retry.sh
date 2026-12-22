#!/usr/bin/env bash
# Runs an npm command, retrying only on registry transport errors, so an outage
# heals while a real failure (bad lockfile, failed script, bad signature) fails
# at once. npm's output is always shown, warnings included.
set -uo pipefail

err=$(mktemp)
trap 'rm -f "$err"' EXIT

for attempt in 1 2 3; do
  if npm "$@" 2> "$err"; then
    cat "$err" >&2
    exit 0
  fi
  cat "$err" >&2
  if ! grep -qE 'code (ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|E50[234]|FETCH_ERROR)|socket hang up' "$err"; then
    exit 1
  fi
  [ "$attempt" -lt 3 ] || break
  echo "npm $1 hit a transport error (attempt $attempt); retrying in $((attempt * 15)) s" >&2
  sleep $((attempt * 15))
done
exit 1
