#!/usr/bin/env bash
# Opt-in: run the local foundation gate and publish the result as a GitHub commit
# status (context aera/foundation-local). Does not replace GitHub Actions.
# Verification remains `pnpm verify:foundation` and does not need gh.
#
# Future (not implemented here): context aera/windows-native for HOME-PC native
# Tauri/NSIS smoke verification.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

CONTEXT="aera/foundation-local"
PUBLISH="${ROOT}/tools/ci/publish-commit-status.sh"
VERIFY="${ROOT}/scripts/verify-foundation.sh"

if ! type -P gh >/dev/null 2>&1; then
  echo "verify-and-status: gh CLI is not installed; no status was published" >&2
  exit 1
fi
if ! gh auth status >/dev/null 2>&1; then
  echo "verify-and-status: gh is not authenticated; no status was published" >&2
  echo "verify-and-status: run gh auth login, or export GH_TOKEN (do not print it)" >&2
  exit 1
fi

SHA="$(git rev-parse HEAD)"
SHORT="${SHA:0:12}"
echo "verify-and-status: commit ${SHA}"

RELEASE=0
VERIFY_ARGS=()
if [[ "${1:-}" == "--release" || "${AERA_VERIFY_RELEASE:-}" == "1" ]]; then
  RELEASE=1
  VERIFY_ARGS+=(--release)
  export AERA_VERIFY_RELEASE=1
fi

DIRTY="$(git status --porcelain)"
if [[ -n "$DIRTY" ]]; then
  echo "verify-and-status: dirty worktree; a published status must match a commit" >&2
  echo "$DIRTY" >&2
  exit 1
fi

if [[ "$RELEASE" == "1" ]]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  if [[ "$BRANCH" == "HEAD" ]]; then
    echo "verify-and-status: release verification refuses a detached HEAD" >&2
    exit 1
  fi
fi

REPO="${AERA_STATUS_REPO:-}"
if [[ -z "$REPO" ]]; then
  REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
fi
if ! gh api "repos/${REPO}/commits/${SHA}" --jq .sha >/dev/null 2>&1; then
  echo "verify-and-status: commit ${SHORT} is not on GitHub (${REPO}); push before publishing a status" >&2
  echo "verify-and-status: no status was published" >&2
  exit 1
fi

if ! "$PUBLISH" pending "$CONTEXT" "Local foundation verify started (${SHORT})" "$SHA"; then
  echo "verify-and-status: could not set pending status; not claiming a published result" >&2
  exit 1
fi

set +e
"$VERIFY" "${VERIFY_ARGS[@]+"${VERIFY_ARGS[@]}"}"
VERIFY_EXIT=$?
set -e

if [[ "$VERIFY_EXIT" -eq 0 ]]; then
  "$PUBLISH" success "$CONTEXT" "Local foundation verify passed (${SHORT})" "$SHA"
  echo "verify-and-status: published ${CONTEXT}=success for ${SHA}"
  exit 0
fi

"$PUBLISH" failure "$CONTEXT" "Local foundation verify failed (${SHORT})" "$SHA" || true
echo "verify-and-status: published ${CONTEXT}=failure for ${SHA}" >&2
exit "$VERIFY_EXIT"
