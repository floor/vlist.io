#!/usr/bin/env bash
# Never emit the remote transcript. Only the markers understood here leave
# this runner's private scratch, even when SSH or a remote command fails.
set +x
set -euo pipefail
export LC_ALL=C
umask 077
exec 2>/dev/null

phase="${DEPLOY_PHASE:-}"
sha="${WORKFLOW_SHA:-}"
attempt="${ACTIVATION:-}"
fail() { printf 'Deployment transport failed.\n'; exit 1; }
trap fail ERR
[[ "$phase" =~ ^(inspect|activate|finish)$ &&
   "$sha" =~ ^[0-9a-f]{40}$ &&
   "$attempt" =~ ^[0-9]+\.[0-9]+$ &&
   "$(git rev-parse --verify HEAD)" == "$sha" ]] || fail
[[ "${SERVER_HOST:-}" =~ ^[A-Za-z0-9][A-Za-z0-9:._-]*$ &&
   "${SERVER_USER:-}" =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] || fail
port="${SERVER_PORT:-22}"
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 &&
   -n "${SERVER_SSH_KEY:-}" && -d "${RUNNER_TEMP:-}" ]] || fail

private="$(mktemp -d "$RUNNER_TEMP/deploy-ssh.XXXXXX")"
cleanup() {
  rm -f "$private/key" "$private/known_hosts" "$private/response" "$private/diagnostics"
  rmdir "$private"
}
trap cleanup EXIT
trap fail HUP INT TERM
printf '%s\n' "$SERVER_SSH_KEY" > "$private/key"
unset SERVER_SSH_KEY

send_script() {
  local key
  for key in DEPLOY_PHASE WORKFLOW_SHA ACTIVATION DEPLOY_MODE SITE_SHA VLIST_VERSION REQUEST_ID \
      BOOTSTRAP_SHA RECOVER_ACTIVATION POSTCHECK RESULT_SHA RESULT_COMMIT; do
    printf 'export %s=%q\n' "$key" "${!key-}"
  done
  printf '%s\n' 'snapshot_check() {' "  cat <<'DEPLOY_SNAPSHOT' | python3 -I -S -B - \"\$@\""
  cat scripts/benchmark-snapshot.py
  printf '%s\n' DEPLOY_SNAPSHOT '}'
  cat scripts/deploy-production.sh
}

timeout_seconds=750
if [[ "$phase" == inspect ]]; then timeout_seconds=60; fi
if [[ "$phase" == activate ]]; then timeout_seconds=2100; fi
transport_status=0
(
  ulimit -S -f 8192
  send_script | timeout --kill-after=5s "${timeout_seconds}s" ssh -F /dev/null -T \
    -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \
    -o "UserKnownHostsFile=$private/known_hosts" -o LogLevel=ERROR -o ConnectTimeout=15 \
    -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -i "$private/key" \
    -p "$port" -l "$SERVER_USER" -- "$SERVER_HOST" 'exec bash -s' \
    > "$private/response" 2> "$private/diagnostics"
) || transport_status=$?

result=""
pending=""
hold=""
warning=false
recovered=false
while IFS= read -r line; do
  if [[ "$line" == 'DEPLOY_WARN snapshot_capacity' ]]; then
    warning=true
  elif [[ "$line" == 'DEPLOY_RECOVERED' ]]; then
    recovered=true
  elif [[ "$line" =~ ^DEPLOY_HOLD\ (bootstrap_sha_unset|bootstrap_evidence_missing|origin_evidence_missing|worker_evidence_missing|previous_attempt_not_proven_complete|rollback_failed|snapshot_confinement_unavailable|snapshot_capacity_exceeded|snapshot_source_unavailable|snapshot_pressure_exceeded|snapshot_busy|snapshot_evidence_missing|snapshot_check_failed|snapshot_cleanup_failed|historical_digest_mismatch|release_superseded|reserved_site_path|release_metadata_mismatch)$ ]]; then
    hold="${BASH_REMATCH[1]}"
  elif [[ "$phase" == inspect && "$line" =~ ^DEPLOY_PENDING\ (none|[0-9]+\.[0-9]+)$ ]]; then
    pending="${BASH_REMATCH[1]}"
  elif [[ "$phase" == activate && "$line" =~ ^DEPLOY_RESULT\ (pending|verify|completed)\ ([0-9]+\.[0-9]+)\ [0-9a-f]{40}\ ([0-9a-f]{7,40}|-)$ &&
          "${BASH_REMATCH[2]}" == "$attempt" ]]; then
    result="$line"
  elif [[ "$phase" == finish && "$line" =~ ^DEPLOY_FINAL\ (restored|committed|noop)\ ([0-9]+\.[0-9]+)(\ (postcheck-failed|benchmark-check-failed|origin-or-worker-evidence-missing|activation-evidence-missing))?$ &&
          "${BASH_REMATCH[2]}" == "$attempt" ]]; then
    result="$line"
  fi
done < "$private/response"

printf 'stdout=%s\npending=%s\nhold=%s\nwarning=%s\nrecovered=%s\n' \
  "$result" "$pending" "$hold" "$warning" "$recovered" >> "$GITHUB_OUTPUT"
if [[ "$transport_status" != 0 ]]; then fail; fi
if [[ "$phase" == inspect && -z "$pending" || "$phase" != inspect && -z "$result" ]]; then fail; fi
printf 'Deployment transport completed.\n'
