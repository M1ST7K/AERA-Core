#!/usr/bin/env bash
# Post a GitHub commit status via `gh api`. Never prints GH_TOKEN or auth headers.
# Usage: publish-commit-status.sh <pending|success|failure|error> <context> <description> <sha>
set -euo pipefail

STATE="${1:-}"
CONTEXT="${2:-}"
DESCRIPTION="${3:-}"
SHA="${4:-}"

usage() {
  echo "usage: publish-commit-status.sh <pending|success|failure|error> <context> <description> <sha>" >&2
  exit 2
}

case "$STATE" in
  pending | success | failure | error) ;;
  *) usage ;;
esac
if [[ -z "$CONTEXT" || -z "$DESCRIPTION" || -z "$SHA" ]]; then
  usage
fi

if ! type -P gh >/dev/null 2>&1; then
  echo "publish-commit-status: gh CLI is not installed" >&2
  exit 1
fi

# Confirm login without dumping credentials. `gh auth status` writes to stderr.
if ! gh auth status >/dev/null 2>&1; then
  echo "publish-commit-status: gh is not authenticated (run gh auth login, or set GH_TOKEN in the environment without printing it)" >&2
  exit 1
fi

REPO="${AERA_STATUS_REPO:-}"
if [[ -z "$REPO" ]]; then
  REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
fi
if [[ -z "$REPO" ]]; then
  echo "publish-commit-status: could not resolve GitHub repository" >&2
  exit 1
fi

# Truncate to GitHub's 140-character description limit.
if [[ ${#DESCRIPTION} -gt 140 ]]; then
  DESCRIPTION="${DESCRIPTION:0:137}..."
fi

ARGS=(
  --method POST
  "repos/${REPO}/statuses/${SHA}"
  -f "state=${STATE}"
  -f "context=${CONTEXT}"
  -f "description=${DESCRIPTION}"
)

TARGET_URL="${AERA_STATUS_TARGET_URL:-}"
if [[ -z "$TARGET_URL" ]]; then
  TARGET_URL="$(gh api "repos/${REPO}/commits/${SHA}" --jq .html_url 2>/dev/null || true)"
fi
if [[ -n "$TARGET_URL" ]]; then
  ARGS+=(-f "target_url=${TARGET_URL}")
fi

if ! gh api "${ARGS[@]}" --jq .id >/dev/null; then
  echo "publish-commit-status: failed to POST ${CONTEXT} (${STATE}) for ${SHA:0:12} on ${REPO}" >&2
  echo "publish-commit-status: the authenticated gh identity cannot write commit statuses (needs statuses:write). No status was published." >&2
  exit 1
fi

echo "publish-commit-status: ${CONTEXT} ${STATE} ${SHA}"
