#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="${AERA_COMPOSE_FILE:-$ROOT/deploy/production/compose.yml}"
PUBLIC_HEALTH_URL="${AERA_PUBLIC_HEALTH_URL:-https://aera-api.213-171-12-246.sslip.io/v1/health}"
WAIT_SECONDS="${AERA_DEPLOY_WAIT_SECONDS:-120}"

fail() {
  printf 'deploy: ERROR: %s\n' "$*" >&2
  exit 1
}

for command_name in git docker curl; do
  command -v "$command_name" >/dev/null 2>&1 || fail "$command_name is required"
done

cd "$ROOT"
dirty="$(git status --porcelain)"
if [[ -n "$dirty" ]]; then
  printf '%s\n' "$dirty" >&2
  fail "refusing production deploy from a dirty worktree"
fi

sha="${AERA_BUILD_SHA:-$(git rev-parse HEAD)}"
[[ "$sha" =~ ^[0-9a-fA-F]{7,40}$ ]] || fail "AERA_BUILD_SHA must be a 7-40 character Git SHA"
sha="$(printf '%s' "$sha" | tr 'A-F' 'a-f')"
export AERA_BUILD_SHA="$sha"

docker compose version >/dev/null
[[ -f "$COMPOSE_FILE" ]] || fail "compose file not found: $COMPOSE_FILE"

rollback_tag=""
old_image_id="$(docker image inspect aera-app:prod --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$old_image_id" ]]; then
  rollback_tag="aera-app:rollback-$(date -u +%Y%m%dT%H%M%SZ)"
  docker tag "$old_image_id" "$rollback_tag"
  printf 'deploy: preserved previous image as %s\n' "$rollback_tag"
fi
printf 'deploy: building %s at %s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker compose -f "$COMPOSE_FILE" build --pull migrate

printf 'deploy: starting production stack\n'
docker compose -f "$COMPOSE_FILE" up -d --remove-orphans

attempts=$(( (WAIT_SECONDS + 1) / 2 ))
last_health=""
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  last_health="$(curl --fail --silent --show-error --max-time 5 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)"
  if [[ "$last_health" == *'"status":"ok"'* && "$last_health" == *"\"commitSha\":\"$sha\""* ]]; then
    printf 'deploy: verified public health commitSha=%s\n' "$sha"
    docker compose -f "$COMPOSE_FILE" ps
    exit 0
  fi
  sleep 2
done
printf 'deploy: public health did not converge to %s within %ss\n' "$sha" "$WAIT_SECONDS" >&2
if [[ -n "$last_health" ]]; then
  printf 'deploy: last health payload: %s\n' "$last_health" >&2
fi
docker compose -f "$COMPOSE_FILE" ps >&2 || true

if [[ -n "$rollback_tag" ]]; then
  printf 'deploy: previous image is preserved as %s\n' "$rollback_tag" >&2
  printf 'deploy: do not roll application code back automatically after migrations; assess schema compatibility first\n' >&2
fi

exit 1
