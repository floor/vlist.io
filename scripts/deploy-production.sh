set -euo pipefail

# Only fixed protocol records use fd 8. Build, origin and recovery diagnostics
# stay on the host. The SSH client also filters diagnostics before reporting.
exec 8>&1
exec >/dev/null 2>&1
emit() { printf "$@" >&8; }
hold() { emit 'DEPLOY_HOLD %s\n' "$1"; exit 1; }

APP_DIR="/home/floor/vlist.io"
cd "$APP_DIR"
[[ "${ACTIVATION:-}" =~ ^[0-9]+\.[0-9]+$ && "${WORKFLOW_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || exit 1
[[ ! -L .deploy-lock && ! -L .deploy-pending ]] || exit 1

read_pending() {
  {
    read -r owner pending_kind pending_receipt &&
    read -r previous_sha previous_nodes previous_assets &&
    read -r next_sha next_nodes next_assets next_version next_commit &&
    read -r pending_workers
  } < .deploy-pending &&
    [[ "$owner" =~ ^[0-9]+\.[0-9]+$ && "$pending_kind" =~ ^(switch|verify|completed)$ ]]
}

if [ "${DEPLOY_PHASE:-}" = inspect ]; then
  if [ -e .deploy-lock ]; then
    exec 9<.deploy-lock
    flock -s 9
  elif [ -e .deploy-pending ]; then
    hold previous_attempt_not_proven_complete
  fi
  if [ -f .deploy-pending ]; then
    read_pending || hold previous_attempt_not_proven_complete
    emit 'DEPLOY_PENDING %s\n' "$owner"
  else
    emit 'DEPLOY_PENDING none\n'
  fi
  exit 0
fi

[[ "$DEPLOY_PHASE" == activate || "$DEPLOY_PHASE" == finish ]] || exit 1
exec 9>>.deploy-lock
flock -x 9

if [ -f .deploy-pending ]; then
  read_pending || hold previous_attempt_not_proven_complete
  if [ "$DEPLOY_PHASE" = finish ]; then
    [ "$owner" = "$ACTIVATION" ] || hold previous_attempt_not_proven_complete
  else
    [[ "$owner" != "$ACTIVATION" && "${RECOVER_ACTIVATION:-}" == "$owner" ]] ||
      hold previous_attempt_not_proven_complete
  fi
elif [ "$DEPLOY_PHASE" = finish ]; then
  case "${POSTCHECK:-rollback}" in
    edge|noop) hold snapshot_evidence_missing ;;
  esac
  emit 'DEPLOY_FINAL noop %s\n' "$ACTIVATION"
  exit 0
fi

export PATH="$HOME/.bun/bin:$HOME/bin:$HOME/.local/share/fnm:$PATH"
eval "$(fnm env)"

# The live path is node_modules/vlist: src/server/config.ts resolves
# it with realpathSync at startup, so a running worker keeps the
# generation it started with until pm2 reload. node_modules is
# therefore a link to a generation directory, and publishing is one
# rename over that link: rename(2) replaces the link atomically, and
# the one-time conversion of today's real directory swaps it with a
# hardlink copy in one renameat2(RENAME_EXCHANGE) (renamex_np on
# Darwin, where the regression harness runs). A pair of renames
# leaves the path absent between them; a killed run proved that is
# not safe. Recovery therefore runs before the helper that writes
# the live path is even created, and restores an absent path with
# one rename of its own.

# A live tree is one whose package.json is readable through the
# node_modules path — the same path the server opened at startup.
live_ok() { [ -f node_modules/vlist/package.json ]; }

# Publish a generation as the live link in one rename. The temp
# link is created under a name no reader uses; the rename then
# replaces the old link with the new one atomically.
publish_link() {
  ln -s "$1" .deploy-link.tmp
  bun "$APP_DIR/.deploy-swap.ts" swap .deploy-link.tmp node_modules
}

# Put a complete tree at the live path with one rename. Only called
# while the path is absent or dangling, so no readable tree is lost;
# an incomplete real directory is refused rather than replaced. It
# uses no helper, because it must run before one exists.
adopt_live() {
  if [ -e node_modules ] && [ ! -L node_modules ]; then
    echo "❌ cannot restore node_modules over an incomplete directory"
    exit 1
  fi
  rm -f node_modules
  mv "$1" node_modules
}

# Repair whatever a killed run left BEFORE any fetch, install or
# build can fail. A run killed during install leaves a partial side
# directory; during the exchange, the old tree at the temp name or
# a dangling temp link; under the old script, the tree in
# .deploy-prev with no node_modules. It runs before the swap helper
# is written and uses only shell commands.
recover_live_path() {
  rm -rf .deploy-probe
  if live_ok; then
    # The live path is valid. Leftovers are unreferenced: an old
    # tree at the temp name (cleanup died after an exchange), or a
    # temp link from a publication that never happened.
    if [ -L .deploy-link.tmp ]; then rm -f .deploy-link.tmp; else rm -rf .deploy-link.tmp; fi
    return 0
  fi
  # The live path is absent or dangling. Restore a valid tree before
  # anything else runs, from the first source that has one.
  if [ -L .deploy-link.tmp ] && [ -f .deploy-link.tmp/vlist/package.json ]; then
    adopt_live .deploy-link.tmp
  elif [ -d .deploy-prev ] && [ -f .deploy-prev/vlist/package.json ]; then
    # The old script's swap left the previous tree here. The live
    # path is already absent, so one rename can restore it.
    adopt_live .deploy-prev
  else
    newest=""
    for candidate in .deploy-nodes/*; do
      [ -f "$candidate/vlist/package.json" ] || continue
      newest="$candidate"
    done
    if [ -n "$newest" ]; then
      ln -s "$newest" .deploy-link.tmp
      adopt_live .deploy-link.tmp
    else
      echo "❌ node_modules is gone and no generation can restore it"
      exit 1
    fi
  fi
  if ! live_ok; then
    echo "❌ recovery did not restore node_modules/vlist"
    exit 1
  fi
  rm -f .deploy-link.tmp
}

# One-time conversion of today's real node_modules directory to the
# link layout. A hardlink copy is complete before the exchange, so
# both names hold a full tree; the exchange then swaps them in one
# syscall. A kill at any step leaves either the original layout
# untouched, an unreferenced hardlink copy, or the link layout
# already in place — never a missing live path.
migrate_to_link() {
  if [ -L node_modules ]; then return 0; fi
  if [ ! -d node_modules ] || ! live_ok; then
    echo "❌ cannot migrate: node_modules is not a complete live tree"
    exit 1
  fi
  mkdir -p .deploy-nodes
  stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
  generation=".deploy-nodes/legacy-$stamp"
  partial="$generation.partial"
  rm -rf "$partial"
  bun "$APP_DIR/.deploy-swap.ts" hardlink node_modules "$partial"
  mv "$partial" "$generation"
  ln -s "$generation" .deploy-link.tmp
  if ! bun "$APP_DIR/.deploy-swap.ts" exchange node_modules .deploy-link.tmp; then
    rm -f .deploy-link.tmp
    echo "❌ atomic exchange is unavailable; node_modules was not touched"
    exit 1
  fi
  # The old real directory is now at the temp name. Readers kept a
  # complete tree at the live path the whole time.
  rm -rf .deploy-link.tmp
  if ! live_ok; then
    echo "❌ migration did not leave a readable live path"
    exit 1
  fi
}

# Prove the mechanisms before the install can fail. The exchange is
# needed only for the one-time migration; a steady-state server
# publishes with rename alone.
probe_publication() {
  mkdir -p .deploy-probe
  ln -s one .deploy-probe/a
  ln -s two .deploy-probe/b
  if ! bun "$APP_DIR/.deploy-swap.ts" swap .deploy-probe/a .deploy-probe/b; then
    echo "❌ cannot publish node_modules with one rename"
    exit 1
  fi
  if [ ! -L .deploy-probe/b ]; then
    echo "❌ the rename did not replace the link"
    exit 1
  fi
  rm -rf .deploy-probe
  if [ ! -L node_modules ]; then
    mkdir -p .deploy-probe/dir
    ln -s .deploy-probe/dir .deploy-probe/link
    if ! bun "$APP_DIR/.deploy-swap.ts" exchange .deploy-probe/dir .deploy-probe/link; then
      echo "❌ atomic exchange is unavailable on this server's filesystem"
      exit 1
    fi
    rm -rf .deploy-probe
  fi
}

prepare_generations() {
  recover_live_path
  cat > .deploy-swap.ts <<'DEPLOY_SWAP'
import { lstatSync, readdirSync, readlinkSync, symlinkSync, mkdirSync, linkSync, copyFileSync, renameSync } from "node:fs";
import { join } from "node:path";

const [cmd, a, b] = process.argv.slice(2);

async function exchange(from: string, to: string): Promise<boolean> {
  const { dlopen, FFIType } = await import("bun:ffi");
  if (process.platform === "linux") {
    for (const name of ["libc.so.6", "libc.so"]) {
      try {
        const { symbols } = dlopen(name, {
          renameat2: {
            args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32],
            returns: FFIType.i32,
          },
        });
        // AT_FDCWD, RENAME_EXCHANGE: both names remain valid.
        return symbols.renameat2(-100, from, -100, to, 2) === 0;
      } catch {}
    }
    return false;
  }
  try {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
    });
    // RENAME_SWAP: atomic, and source and target may differ in type.
    return symbols.renamex_np(from, to, 2) === 0;
  } catch {
    return false;
  }
}

function hardlink(src: string, dst: string): void {
  const stat = lstatSync(src);
  if (stat.isSymbolicLink()) return symlinkSync(readlinkSync(src), dst);
  if (stat.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src)) hardlink(join(src, entry), join(dst, entry));
    return;
  }
  if (stat.isFile()) {
    try { linkSync(src, dst); } catch { copyFileSync(src, dst); }
    return;
  }
  throw new Error("cannot copy " + src);
}

switch (cmd) {
  case "exchange": if (!(await exchange(a, b))) process.exit(1); break;
  case "swap": renameSync(a, b); break;
  case "hardlink": hardlink(a, b); break;
  default: console.error("usage: exchange|swap|hardlink"); process.exit(2);
}
DEPLOY_SWAP
  probe_publication
  migrate_to_link
  migrate_assets
}

publish_assets() {
  ln -s "$1" .deploy-assets.tmp
  bun "$APP_DIR/.deploy-swap.ts" swap .deploy-assets.tmp dist
}

migrate_assets() {
  if [ -L dist ]; then
    [ -d dist ] || return 1
    rm -rf .deploy-assets.tmp
    return
  fi
  [ -d dist ] || return 1
  rm -rf .deploy-assets.tmp
  mkdir -p .deploy-assets
  local legacy=".deploy-assets/legacy-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  bun "$APP_DIR/.deploy-swap.ts" hardlink dist "$legacy"
  ln -s "$legacy" .deploy-assets.tmp
  bun "$APP_DIR/.deploy-swap.ts" exchange dist .deploy-assets.tmp
  rm -rf .deploy-assets.tmp
}

# Validate the stamp and compare just the three release contract
# fields. The package and the running worker both have a stamp.
release_stamp() {
  bun -e '
    const value = JSON.parse(process.argv[1]);
    if (!value || typeof value.version !== "string" ||
        !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value.version) ||
        typeof value.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(value.commit) ||
        value.released !== true) process.exit(1);
    console.log(value.version + " " + value.commit);
  ' "$1"
}

local_stamp() {
  release_stamp "$(cat "$1/vlist/dist/version.json")"
}

verify_origin() {
  local sha="$1" expected="$2" page stamp
  # A worker embeds its site SHA in the example bundle URLs.
  page="$(curl -fsS --max-time 10 http://127.0.0.1:3338/examples/basic/)" || return 1
  local short
  short="$(git rev-parse --short "$sha")" || return 1
  grep -E -- "/dist/examples/basic/[^\" ]+\?v=[^\" ]+-$short[\"']" <<< "$page" >/dev/null || return 1
  stamp="$(curl -fsS --max-time 10 http://127.0.0.1:3338/dist/version.json)" || return 1
  [ "$(release_stamp "$stamp")" = "$expected" ] || return 1
  [ -s dist/benchmarks/script.js ] &&
    curl -fsS --max-time 10 http://127.0.0.1:3338/dist/benchmarks/script.js | cmp -s - dist/benchmarks/script.js
}

wait_for_origin() {
  local attempt
  for attempt in $(seq 1 6); do
    if verify_origin "$1" "$2"; then return 0; fi
    sleep 3
  done
  echo "Origin does not serve the expected site SHA and library release." >&2
  return 1
}

reload_site() {
  pm2 reload vlist.io --update-env || pm2 start ecosystem.config.cjs
}

worker_identities() {
  local raw listeners listener_pids
  local -a pids
  raw="$(pm2 pid vlist.io)" || return 1
  mapfile -t pids < <(printf '%s\n' "$raw" | sort -n)
  [[ "${#pids[@]}" == 2 && "${pids[0]}" =~ ^[1-9][0-9]*$ &&
     "${pids[1]}" =~ ^[1-9][0-9]*$ && "${pids[0]}" != "${pids[1]}" ]] || return 1
  listeners="$(ss -Hltpn 'sport = :3338')" || return 1
  if grep -vE 'pid=[1-9][0-9]*,' <<< "$listeners" >/dev/null; then return 1; fi
  listener_pids="$(grep -oE 'pid=[1-9][0-9]*,' <<< "$listeners" |
    cut -c5- | tr -d ',' | sort -nu | paste -sd ' ' -)" || return 1
  [ "$listener_pids" = "${pids[*]}" ] || return 1
  printf '%s %s\n' "${pids[@]}"
}

wait_for_workers() {
  local original="$1" actual attempt
  for attempt in $(seq 1 6); do
    if actual="$(worker_identities)" &&
       ! grep -Fw -f <(tr ' ' '\n' <<< "$original") <<< "$actual" >/dev/null; then
      printf '%s\n' "$actual"
      return 0
    fi
    sleep 3
  done
  echo "Could not confirm two replacement workers listening on the origin port." >&2
  return 1
}

write_pending() {
  {
    printf '%s %s %s\n' "$owner" "$pending_kind" "$pending_receipt"
    printf '%s %s %s\n' "$previous_sha" "$previous_nodes" "$previous_assets"
    printf '%s %s %s %s %s\n' "$next_sha" "$next_nodes" "$next_assets" "$next_version" "$next_commit"
    printf '%s\n' "$pending_workers"
  } > .deploy-pending.tmp
  mv .deploy-pending.tmp .deploy-pending
}

clear_pending() {
  rm -f .deploy-pending
}

# Restore only the application and its generations. The data directory stays
# in place, including any SQLite writes made during the provisional activation.
recover_deployment() {
  [ -f .deploy-pending ] || return 0
  local recorded_sha recorded_nodes restored
  read_pending || return 1
  read -r recorded_sha recorded_nodes _ < .deploy-live || return 1
  if [ "$recorded_nodes" != "$next_nodes" ]; then
    echo "Restoring the previous site checkout, dependencies and assets."
    git checkout --detach --force "$previous_sha" || return 1
    rm -f .deploy-link.tmp .deploy-assets.tmp || return 1
    publish_link "$previous_nodes" || return 1
    publish_assets "$previous_assets" || return 1
    reload_site || return 1
    restored="$(local_stamp node_modules)" || return 1
    wait_for_origin "$previous_sha" "$restored" || return 1
    if [ "$pending_workers" = "-" ]; then
      worker_identities >/dev/null || return 1
    else
      wait_for_workers "$pending_workers" >/dev/null || return 1
    fi
  fi
  clear_pending
}

owns_pending=false
on_exit() {
  local result=$?
  trap - EXIT
  if [ "$result" -ne 0 ] && [ "$owns_pending" = true ]; then
    if recover_deployment; then
      emit 'DEPLOY_RECOVERED\n'
    else
      emit 'DEPLOY_HOLD rollback_failed\n'
    fi
  fi
  exit "$result"
}
trap on_exit EXIT
trap 'exit 1' HUP INT TERM

record_live() {
  # Update the SHA, generation and receipt in one rename.
  {
    printf '%s %s %s\n' "$1" "$2" "$3"
    if [ -f .deploy-live ]; then tail -n +2 .deploy-live; fi
    if [ -n "${4:-}" ] && ! grep -Fxq -- "$4" .deploy-live 2>/dev/null; then
      printf '%s\n' "$4"
    fi
  } > .deploy-live.tmp
  mv .deploy-live.tmp .deploy-live
}

verify_pending_origin() {
  [ "$(git rev-parse HEAD)" = "$next_sha" ] &&
  [ "$(readlink node_modules)" = "$next_nodes" ] &&
  [ "$(readlink dist)" = "$next_assets" ] &&
  [ "$pending_workers" != "-" ] &&
  [ "$(worker_identities)" = "$pending_workers" ] &&
  wait_for_origin "$next_sha" "$next_version $next_commit" &&
  [ "$(worker_identities)" = "$pending_workers" ]
}

run_snapshot() {
  local output line checked=false reason=snapshot_check_failed
  local succeeded=true
  output="$(snapshot_check "$1" "$ACTIVATION" "$WORKFLOW_SHA")" || succeeded=false
  while IFS= read -r line; do
    case "$line" in
      'SNAPSHOT WARNING') emit 'DEPLOY_WARN snapshot_capacity\n' ;;
      'SNAPSHOT OK') checked=true ;;
      'SNAPSHOT HOLD '*) reason="${line#SNAPSHOT HOLD }" ;;
    esac
  done <<< "$output"
  if [[ "$succeeded" == true && "$checked" == true ]]; then return 0; fi
  case "$reason" in
    snapshot_confinement_unavailable|snapshot_capacity_exceeded|snapshot_source_unavailable|snapshot_pressure_exceeded|snapshot_busy|snapshot_evidence_missing|snapshot_check_failed|snapshot_cleanup_failed|historical_digest_mismatch) ;;
    *) reason=snapshot_check_failed ;;
  esac
  emit 'DEPLOY_HOLD %s\n' "$reason"
  return 1
}

restore_activation() {
  owns_pending=false
  if ! recover_deployment; then
    emit 'DEPLOY_HOLD rollback_failed\n'
    exit 1
  fi
  # The prior app is already restored. Attempt-owned cleanup can discard the
  # candidate image without touching the before or replacing the cause.
  snapshot_check discard "$ACTIVATION" "$WORKFLOW_SHA" >/dev/null || true
  emit 'DEPLOY_FINAL restored %s %s\n' "$ACTIVATION" "$1"
}

finish_activation() {
  local outcome="${POSTCHECK:-rollback}" candidate
  # Reconcile a process exit after the atomic promotion but before cleanup.
  local recorded_sha recorded_nodes
  read -r recorded_sha recorded_nodes _ < .deploy-live
  if [[ "$pending_kind" == switch && "$recorded_nodes" == "$next_nodes" ]]; then
    clear_pending
    emit 'DEPLOY_FINAL committed %s\n' "$ACTIVATION"
    return
  fi
  local expected_commit="$next_commit"
  if [ "$pending_kind" = completed ]; then
    [ "$outcome" = noop ] || { restore_activation postcheck-failed; return; }
    expected_commit=-
  else
    [ "$outcome" = edge ] || { restore_activation postcheck-failed; return; }
  fi
  if [[ "${RESULT_SHA:-}" != "$next_sha" || "${RESULT_COMMIT:-}" != "$expected_commit" ]]; then
    restore_activation activation-evidence-missing
    return
  fi
  if ! verify_pending_origin; then
    restore_activation origin-or-worker-evidence-missing
    return
  fi
  if ! run_snapshot post; then
    restore_activation benchmark-check-failed
    return
  fi
  if ! verify_pending_origin; then
    restore_activation origin-or-worker-evidence-missing
    return
  fi

  if ! run_snapshot accept; then
    restore_activation benchmark-check-failed
    return
  fi
  if [ "$pending_kind" != completed ]; then
    record_live "$next_sha" "$next_nodes" "$next_assets" "$pending_receipt"
  fi
  clear_pending
  if [ "$pending_kind" != switch ]; then
    rm -f .deploy-swap.ts
    emit 'DEPLOY_FINAL committed %s\n' "$ACTIVATION"
    return
  fi
  # Both the previous and new generations remain available after promotion.
  for candidate in .deploy-nodes/* .deploy-assets/*; do
    [ -e "$candidate" ] || continue
    if [[ "$candidate" == "$next_nodes" || "$candidate" == "$previous_nodes" ||
          "$candidate" == "$next_assets" || "$candidate" == "$previous_assets" ]]; then
      continue
    fi
    rm -rf "$candidate"
  done
  rm -rf .deploy-prev .deploy-next .deploy-probe .deploy-link.tmp
  rm -f .deploy-swap.ts
  emit 'DEPLOY_FINAL committed %s\n' "$ACTIVATION"
}

if [ "$DEPLOY_PHASE" = finish ]; then
  owns_pending=true
  prepare_generations
  finish_activation
  exit 0
fi

# The runner has proved that the exact outstanding attempt is complete.
# Recover first, before the confined precheck removes its retained pair.
if [ -f .deploy-pending ]; then
  prepare_generations
  recover_deployment || hold rollback_failed
  emit 'DEPLOY_RECOVERED\n'
fi

if [ -f .deploy-live ] && ! live_ok; then recover_live_path; fi
if [ ! -f .deploy-live ] && [ -z "${BOOTSTRAP_SHA:-}" ]; then
  hold bootstrap_sha_unset
fi
live_stamp="$(local_stamp node_modules)" || hold origin_evidence_missing
if [ ! -f .deploy-live ]; then
  live_sha="$(git rev-parse HEAD)"
  [[ "${BOOTSTRAP_SHA:-}" =~ ^[0-9a-f]{40}$ && "$live_sha" == "$BOOTSTRAP_SHA" ]] ||
    hold bootstrap_evidence_missing
  git diff --quiet HEAD -- || hold bootstrap_evidence_missing
else
  read -r live_sha live_nodes live_assets < .deploy-live
  if [ "$(git rev-parse HEAD)" != "$live_sha" ] ||
     [ "$(readlink node_modules)" != "$live_nodes" ] || [ "$(readlink dist)" != "$live_assets" ]; then
    hold origin_evidence_missing
  fi
fi

wait_for_origin "$live_sha" "$live_stamp" || hold origin_evidence_missing
previous_workers="$(worker_identities)" || hold worker_evidence_missing
run_snapshot pre
[ "$(worker_identities)" = "$previous_workers" ] || hold worker_evidence_missing
wait_for_origin "$live_sha" "$live_stamp" || hold origin_evidence_missing

# A legacy checkout is adopted only after origin, both workers, and a real
# confined baseline passed. A routine release never adopts the ref at main.
prepare_generations
if [ ! -f .deploy-live ]; then
  record_live "$live_sha" "$(readlink node_modules)" "$(readlink dist)"
fi
read -r live_sha live_nodes live_assets < .deploy-live

if [ "$DEPLOY_MODE" = release ]; then
  site_sha="$live_sha"
  receipt="release:$VLIST_VERSION"
else
  site_sha="$SITE_SHA"
  receipt="site:$REQUEST_ID"
fi
echo "Requested site $site_sha with vlist $VLIST_VERSION."
current_version="${live_stamp%% *}"
if { [ "$site_sha" = "$live_sha" ] && [ "$VLIST_VERSION" = "$current_version" ]; } ||
   grep -Fxq -- "$receipt" .deploy-live; then
  # A duplicate still has a fresh baseline. Keep it pending until all
  # checks finish, even though this attempt will not switch the app.
  owner="$ACTIVATION"
  pending_kind=completed
  pending_receipt="$receipt"
  previous_sha="$live_sha"
  previous_nodes="$live_nodes"
  previous_assets="$live_assets"
  next_sha="$live_sha"
  next_nodes="$live_nodes"
  next_assets="$live_assets"
  next_version="$current_version"
  next_commit="${live_stamp#* }"
  pending_workers="$previous_workers"
  result_commit=-
  if [ "$site_sha" = "$live_sha" ] && [ "$VLIST_VERSION" = "$current_version" ]; then
    pending_kind=verify
    result_commit="$next_commit"
  fi
  write_pending
  owns_pending=true
  emit 'DEPLOY_RESULT %s %s %s %s\n' "$pending_kind" "$ACTIVATION" "$live_sha" "$result_commit"
  exit 0
fi
if [ "$DEPLOY_MODE" = release ] &&
   [ "$(printf '%s\n' "$VLIST_VERSION" "$current_version" | sort -V | tail -n 1)" = "$current_version" ]; then
  hold release_superseded
fi

if [ "$DEPLOY_MODE" = site ]; then
  git fetch origin +refs/heads/main:refs/remotes/origin/main
  git merge-base --is-ancestor "$site_sha" refs/remotes/origin/main
fi
if git ls-tree --name-only "$site_sha" | grep -E '^(data|dist|node_modules|\.deploy-.*)$' >/dev/null; then
  hold reserved_site_path
fi

# Resolve the published tag from the existing source checkout.
VLIST_DIR="/home/floor/vlist"
git -C "$VLIST_DIR" fetch origin "refs/tags/v$VLIST_VERSION"
release_sha="$(git -C "$VLIST_DIR" rev-parse 'FETCH_HEAD^{commit}')"

# The registry can expose a fresh publish on the abbreviated
# manifest later than it does on the npm view manifest.
for attempt in $(seq 1 60); do
  if curl -sf --max-time 15 -H "Accept: application/vnd.npm.install-v1+json" https://registry.npmjs.org/vlist |
      grep -F "\"$VLIST_VERSION\"" >/dev/null; then
    break
  fi
  if [ "$attempt" = 60 ]; then
    echo "npm does not yet serve vlist@$VLIST_VERSION." >&2
    exit 1
  fi
  sleep 10
done

# Use the selected commit's manifest and build outputs in a side
# directory. Keep the live checkout, links and SQLite files in
# place while the install and builds are still fallible.
rm -rf .deploy-next
mkdir -p .deploy-next
git archive "$site_sha" | tar -xf - -C .deploy-next
bun -e '
  const path = ".deploy-next/package.json";
  const pkg = await Bun.file(path).json();
  pkg.dependencies.vlist = process.argv[1];
  await Bun.write(path, JSON.stringify(pkg) + "\n");
' "$VLIST_VERSION"

install_ok=0
for try in $(seq 1 6); do
  if ( cd .deploy-next && bun install --force --no-cache ); then
    install_ok=1
    break
  fi
  if [ "$try" != 6 ]; then sleep $((try * 10)); fi
done
if [ "$install_ok" != 1 ]; then
  echo "bun install could not resolve vlist@$VLIST_VERSION after 6 attempts." >&2
  rm -rf .deploy-next
  exit 1
fi

stamp="$(local_stamp .deploy-next/node_modules)" || hold release_metadata_mismatch
library_commit="${stamp#* }"
if [ "${stamp%% *}" != "$VLIST_VERSION" ] || [[ "$release_sha" != "$library_commit"* ]]; then
  hold release_metadata_mismatch
fi
package_version="$(bun -e 'console.log((await Bun.file(".deploy-next/node_modules/vlist/package.json").json()).version)')"
[ "$package_version" = "$VLIST_VERSION" ] || hold release_metadata_mismatch
( cd .deploy-next && bun run build:examples )
( cd .deploy-next && VLIST_BENCH_ROOT="$APP_DIR/.deploy-next/node_modules/vlist" bun run build:bench )

# Keep the source checkout used by the file browser current.
git -C "$VLIST_DIR" fetch origin main
git -C "$VLIST_DIR" reset --hard origin/main
( cd "$VLIST_DIR" && bun install --frozen-lockfile && bun run build )

# The demo photos are their own repository, served from PHOTOS_DIR
# (next to this checkout, outside it). Clone it the first time,
# fast-forward it after. A failure, or a missing directory, is
# logged and the deploy continues: every picture's chain falls back
# to the picsum URL and then to its committed SVG.
PHOTOS_DIR="/home/floor/vlist-io-photos"
echo "🖼  Syncing the photo set into $PHOTOS_DIR..."
if [ ! -d "$PHOTOS_DIR" ]; then
  if git clone --depth 1 https://github.com/floor/vlist-io-photos "$PHOTOS_DIR"; then
    echo "✅ photo set cloned"
  else
    echo "⚠️  photo set clone failed; pages fall back to picsum/SVG"
  fi
elif git -C "$PHOTOS_DIR" fetch --depth 1 origin main && git -C "$PHOTOS_DIR" merge --ff-only FETCH_HEAD; then
  echo "✅ photo set up to date"
else
  echo "⚠️  photo set update failed; keeping the copy already there"
fi

wait_for_origin "$live_sha" "$live_stamp"
[ "$(worker_identities)" = "$previous_workers" ] || {
  hold worker_evidence_missing
}

mkdir -p .deploy-nodes .deploy-assets
name="vlist-$VLIST_VERSION-$(date -u +%Y%m%dT%H%M%SZ)-$$"
generation=".deploy-nodes/$name"
assets=".deploy-assets/$name"
mv .deploy-next/node_modules "$generation"
mv .deploy-next/dist "$assets"
owner="$ACTIVATION"
pending_kind=switch
pending_receipt="$receipt"
previous_sha="$live_sha"
previous_nodes="$(readlink node_modules)"
previous_assets="$(readlink dist)"
next_sha="$site_sha"
next_nodes="$generation"
next_assets="$assets"
next_version="$VLIST_VERSION"
next_commit="$library_commit"
pending_workers=-
write_pending
owns_pending=true

git checkout --detach --force "$site_sha"
publish_link "$generation"
publish_assets "$assets"
reload_site
pending_workers="$(wait_for_workers "$previous_workers")"
wait_for_origin "$site_sha" "$stamp"
[ "$(worker_identities)" = "$pending_workers" ]
write_pending

emit 'DEPLOY_RESULT pending %s %s %s\n' "$ACTIVATION" "$site_sha" "$library_commit"
