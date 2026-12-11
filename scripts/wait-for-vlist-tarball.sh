#!/usr/bin/env bash
# Wait until the exact npm tarball for one vlist release returns HTTP 200.
# bun install fetches https://registry.npmjs.org/vlist/-/vlist-X.Y.Z.tgz.
# A fresh publish can already be in the abbreviated manifest while Cloudflare
# still serves a cached 404 for that URL (public, max-age=300). On 2026-12-11
# the 3.9.0 deploy's six install retries all fell inside that window. Polling
# this URL delays the deploy instead of failing it.
#
#   bash scripts/wait-for-vlist-tarball.sh 3.9.0
#
# WAIT_INTERVAL is the seconds between polls (default 15).
# WAIT_TIMEOUT is the seconds before failing (default 600, ten minutes).
# CURL_BIN overrides the curl binary (tests point it at a fake).
set -euo pipefail

version="${1:-}"
interval="${WAIT_INTERVAL:-15}"
timeout="${WAIT_TIMEOUT:-600}"
curl_bin="${CURL_BIN:-curl}"

if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "❌ not a plain semver: ${version:-<empty>}"
  exit 1
fi
if ! [[ "$interval" =~ ^[1-9][0-9]*$ ]]; then
  echo "❌ WAIT_INTERVAL must be a positive integer"
  exit 1
fi
if ! [[ "$timeout" =~ ^[0-9]+$ ]]; then
  echo "❌ WAIT_TIMEOUT must be a non-negative integer"
  exit 1
fi

url="https://registry.npmjs.org/vlist/-/vlist-${version}.tgz"
deadline=$((SECONDS + timeout))
last="000"

while true; do
  last="$("$curl_bin" -sS -o /dev/null -w "%{http_code}" --max-time 30 "$url")" || last="000"
  if [[ "$last" == "200" ]]; then
    echo "✅ ${url} returned 200"
    exit 0
  fi
  if (( SECONDS >= deadline )); then
    echo "❌ ${url} did not return 200 after ${timeout}s (last status: ${last})"
    exit 1
  fi
  remain=$((deadline - SECONDS))
  if (( interval < remain )); then
    sleep "$interval"
  elif (( remain > 0 )); then
    sleep "$remain"
  fi
done
