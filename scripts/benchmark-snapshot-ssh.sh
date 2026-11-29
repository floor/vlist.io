#!/usr/bin/env bash
# Keep the SSH transcript private, including diagnostics produced before Python starts.
set +x
set -euo pipefail
export LC_ALL=C
umask 077
exec 2>/dev/null

fail() {
  printf 'Snapshot failed.\n'
  exit 1
}
trap fail ERR
phase="${SNAPSHOT_PHASE:-}"
sha="${SNAPSHOT_SHA:-}"
[[ "$phase" == before || "$phase" == after ]] || fail
[[ "$sha" =~ ^[0-9a-f]{40}$ && "$sha" == "${EXPECTED_SHA:-}" ]] || fail
[[ "$(git rev-parse --verify HEAD)" == "$sha" ]] || fail
[[ "${SERVER_HOST:-}" =~ ^[A-Za-z0-9][A-Za-z0-9:.\_-]*$ &&
   "${SERVER_USER:-}" =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] || fail
port="${SERVER_PORT:-22}"
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 && -n "${SERVER_SSH_KEY:-}" ]] || fail

private="$(mktemp -d "${RUNNER_TEMP:?}/snapshot-ssh.XXXXXX")"
cleanup() {
  rm -f "$private/key" "$private/known_hosts" "$private/response" "$private/diagnostics"
  rmdir "$private"
}
trap cleanup EXIT
trap fail HUP INT TERM
printf '%s\n' "$SERVER_SSH_KEY" > "$private/key"
unset SERVER_SSH_KEY
if ! (
  ulimit -f 32
  timeout --kill-after=5s 120s ssh -F /dev/null -T -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=accept-new \
    -o "UserKnownHostsFile=$private/known_hosts" -o LogLevel=ERROR \
    -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 \
    -i "$private/key" -p "$port" -l "$SERVER_USER" -- "$SERVER_HOST" \
    "exec python3 -I -S -B - $phase $sha" \
    < scripts/benchmark-snapshot.py > "$private/response" 2> "$private/diagnostics"
); then
  # Only fixed, one-line helper diagnostics are eligible for the run log.
  for status in 'Snapshot rejected.' 'Snapshot unavailable.' 'Snapshot protection unavailable.' \
    'Snapshot comparison failed.' 'Snapshot busy.'; do
    if cmp -s "$private/response" <(printf '%s\n' "$status"); then
      printf '%s\n' "$status"
      exit 1
    fi
  done
  fail
fi

# An SSH banner or untrusted JSON field can never become a workflow log.
# Aggregate evidence is retained in the on-host manifest.
if ! python3 -I -S -B - "$private/response" <<'PY'
import json
from pathlib import Path
import re
import sys

def unique_pairs(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError()
    return value

raw = Path(sys.argv[1]).read_bytes()
if len(raw) > 4096 or raw.count(b"\n") != 1 or not raw.endswith(b"\n"):
    sys.exit(1)
result = json.loads(raw, object_pairs_hook=unique_pairs)
tables = {"benchmark_runs", "benchmark_metrics", "comparison_runs", "comparison_metrics",
          "ci_benchmark_runs", "ci_benchmark_metrics"}
if type(result) is not dict or set(result) != tables:
    sys.exit(1)
for value in result.values():
    if type(value) is not dict or set(value) != {"count", "max_id", "sha256"}:
        sys.exit(1)
    count, maximum, digest = value["count"], value["max_id"], value["sha256"]
    if type(count) is not int or not 0 <= count <= 2**63 - 1:
        sys.exit(1)
    if count == 0:
        if maximum is not None:
            sys.exit(1)
    elif type(maximum) is not int or not count <= maximum <= 2**63 - 1:
        sys.exit(1)
    if type(digest) is not str or not re.fullmatch(r"[a-f0-9]{64}", digest):
        sys.exit(1)
PY
then
  fail
fi
if [[ "$phase" == after ]]; then
  printf 'Snapshot comparison passed. Historical SHA-256 digests matched through all six saved high-water marks, and row counts did not shrink.\n'
else
  printf 'Snapshot completed.\n'
fi
