#!/usr/bin/env bash
# Resolve the event before the credential-bearing deploy job can start.
set -euo pipefail
export LC_ALL=C

version_pattern='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
sha_pattern='[0-9a-f]{40}'

emit() {
  printf 'mode=%s\nsha=%s\nversion=%s\n' "$1" "$2" "$3" >> "$GITHUB_OUTPUT"
}

fail() {
  echo "::error::$1" >&2
  printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
  exit 1
}

[[ "$EVENT_REF" == refs/heads/main ]] || fail 'Production deployments require the main workflow.'
case "$EVENT_NAME" in
  repository_dispatch)
    version="${DISPATCH_VERSION#v}"
    [[ "$version" =~ ^$version_pattern$ ]] || fail 'Site redeploy held: release dispatch requires an exact stable version.'
    emit release "" "$version"
    ;;
  push)
    if [[ "$APPROVED_PAIR" =~ ^($sha_pattern)\ ($version_pattern)$ && "${BASH_REMATCH[1]}" == "$EVENT_SHA" ]]; then
      emit site "$EVENT_SHA" "${BASH_REMATCH[2]}"
    else
      printf 'Production held for site SHA %s pending an exact release line.\n' "$EVENT_SHA" >> "$GITHUB_STEP_SUMMARY"
      emit held "" ""
    fi
    ;;
  workflow_dispatch)
    [[ "$REQUEST_SHA" =~ ^$sha_pattern$ && "$REQUEST_VERSION" =~ ^$version_pattern$ ]] ||
      fail 'Manual deploy requires an exact SHA and stable version.'
    [[ "$APPROVED_PAIR" == "$REQUEST_SHA $REQUEST_VERSION" ]] ||
      fail 'The requested site SHA and library version have no matching release line.'
    emit site "$REQUEST_SHA" "$REQUEST_VERSION"
    ;;
  *)
    fail 'Unsupported production event.'
    ;;
esac
