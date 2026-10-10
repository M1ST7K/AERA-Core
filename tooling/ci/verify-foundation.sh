#!/usr/bin/env bash
# Local foundation gate. GitHub Actions can fail before runner allocation; this is the
# command that actually runs the checks. Use --release (or AERA_VERIFY_RELEASE=1)
# to also refuse a dirty worktree and require real PostgreSQL verification.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

SHA="$(git rev-parse HEAD)"
echo "verify:foundation start ${SHA}"

RELEASE=0
if [[ "${1:-}" == "--release" || "${AERA_VERIFY_RELEASE:-}" == "1" ]]; then
  RELEASE=1
fi

if [[ "$RELEASE" == "1" ]]; then
  DIRTY="$(git status --porcelain)"
  if [[ -n "$DIRTY" ]]; then
    echo "verify:foundation: dirty worktree (release mode)" >&2
    echo "$DIRTY" >&2
    exit 1
  fi
fi

if [[ -n "${AERA_TEST_DATABASE_URL:-}" ]]; then
  export AERA_REQUIRE_REAL_PG=1
  echo "verify:foundation: real PostgreSQL race suite required"
elif [[ "$RELEASE" == "1" ]]; then
  echo "verify:foundation: AERA_TEST_DATABASE_URL is required in release mode" >&2
  exit 1
else
  echo "verify:foundation: AERA_TEST_DATABASE_URL unset; real PostgreSQL race suite will skip"
fi

PGLITE_GATE_DIR="${AERA_PGLITE_GATE_DIR:-${TMPDIR:-/tmp}/aera-blueprint-migrations-${SHA}}"
rm -rf "$PGLITE_GATE_DIR"
echo "verify:foundation: migration chain 0001 -> current on fresh PGlite"
AERA_PGLITE_DIR="$PGLITE_GATE_DIR" pnpm db:migrate
rm -rf "$PGLITE_GATE_DIR"

if [[ -n "${AERA_TEST_DATABASE_URL:-}" ]]; then
  echo "verify:foundation: migration chain 0001 -> current on PostgreSQL"
  DATABASE_URL="$AERA_TEST_DATABASE_URL" pnpm db:migrate
fi

pnpm format:check
pnpm test:repo
pnpm lint
pnpm typecheck
pnpm test:deploy-contract
pnpm test
pnpm test:api-flow
pnpm test:contracts
pnpm --filter @aera/desktop build
pnpm --filter @aera/tracking build

echo "verify:foundation end ${SHA}"
