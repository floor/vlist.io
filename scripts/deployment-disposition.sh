#!/usr/bin/env bash
# A runner must positively identify the activation before it can be promoted.
set -euo pipefail

action=rollback
reason="activation evidence is missing"
if [[ "$SSH" == success && "$RESULT" == success ]]; then
  case "$OUTCOME" in
    pending)
      if [[ "$PURGE" == success && "$VERIFY" == success ]]; then
        action=edge
        reason=""
      elif [[ "$PURGE" == failure ]]; then
        reason="CDN purge failed"
      else
        reason="edge verification failed or evidence is missing"
      fi
      ;;
    verify|completed)
      action=noop
      reason=""
      if [[ "$OUTCOME" == verify && ( "$PURGE" != success || "$VERIFY" != success ) ]]; then
        reason="edge verification failed or evidence is missing"
      fi
      ;;
  esac
fi
printf 'action=%s\nreason=%s\n' "$action" "$reason" >> "$GITHUB_OUTPUT"
