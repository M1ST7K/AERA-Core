#!/usr/bin/env bash
# Billing-independent foundation gate publisher.
# Requires an authenticated GitHub CLI (or GH_TOKEN understood by gh).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

REPO="${AERA_GITHUB_REPO:-M1ST7K/AERA}"
CONTEXT="aera/foundation-local"
SHA="$(git rev-parse HEAD)"

if ! command -v gh >/dev/null 2>&1; then
  echo "verify:foundation:status: GitHub CLI (gh) is required" >&2
  exit 127
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "verify:foundation:status: gh is not authenticated" >&2
  exit 1
fi

post_status() {
  local state="$1"
  local description="$2"
  gh api --method POST "repos/${REPO}/statuses/${SHA}" \
    -f state="$state" \
    -f context="$CONTEXT" \
    -f description="$description" \
    >/dev/null
}

echo "verify:foundation:status: repo=${REPO} sha=${SHA}"
post_status pending "Local foundation verification running"

set +e
bash scripts/verify-foundation.sh --release
RESULT=$?
set -e

if [[ "$RESULT" -eq 0 ]]; then
  post_status success "Local foundation verification passed"
  echo "verify:foundation:status: published success for ${SHA}"
  exit 0
fi

if ! post_status failure "Local foundation verification failed"; then
  echo "verify:foundation:status: verification failed and failure status could not be published" >&2
fi
echo "verify:foundation:status: verification failed for ${SHA}" >&2
exit "$RESULT"
