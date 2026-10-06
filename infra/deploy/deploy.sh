#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/infra/docker/compose.yml"
ENV_FILE="${AERA_ENV_FILE:-/etc/aera/aera.env}"
PUBLIC_HEALTH_URL=""
WAIT_SECONDS="${AERA_DEPLOY_WAIT_SECONDS:-120}"

fail() {
  printf 'deploy: ERROR: %s\n' "$*" >&2
  exit 1
}

for command_name in git docker curl node grep; do
  command -v "$command_name" >/dev/null 2>&1 || fail "$command_name is required"
done

cd "$ROOT"
dirty="$(git status --porcelain)"
if [[ -n "$dirty" ]]; then
  printf '%s\n' "$dirty" >&2
  fail "refusing production deploy from a dirty worktree"
fi

head_sha="$(git rev-parse HEAD | tr 'A-F' 'a-f')"
[[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || fail "git HEAD is not a full 40-character SHA"
if [[ -n "${AERA_BUILD_SHA:-}" ]]; then
  requested_sha="$(printf '%s' "$AERA_BUILD_SHA" | tr 'A-F' 'a-f')"
  [[ "$requested_sha" == "$head_sha" ]] ||
    fail "AERA_BUILD_SHA must exactly match git HEAD ($head_sha)"
fi
sha="$head_sha"
export AERA_BUILD_SHA="$sha"

# Registration is unsafe to publish without a working verification transport. Validate presence
# before any build/migration/container mutation; the API performs full semantic validation again.
[[ -f "$ENV_FILE" ]] || fail "missing production environment file: $ENV_FILE"
grep -Eq '^AERA_EMAIL_PROVIDER=resend[[:space:]]*$' "$ENV_FILE" ||
  fail "AERA_EMAIL_PROVIDER=resend is required in $ENV_FILE"
grep -Eq '^AERA_RESEND_API_KEY=.+$' "$ENV_FILE" || fail "AERA_RESEND_API_KEY is required in $ENV_FILE"
grep -Eq '^AERA_EMAIL_FROM=.+$' "$ENV_FILE" || fail "AERA_EMAIL_FROM is required in $ENV_FILE"
grep -Eq '^AERA_EMAIL_VERIFY_URL=https://[^[:space:]]+/.+$' "$ENV_FILE" ||
  fail "AERA_EMAIL_VERIFY_URL must be an HTTPS URL with a path in $ENV_FILE"

# Fail closed before any Docker mutation, migration or HTTP request.
PUBLIC_HEALTH_URL="$(node "$ROOT/infra/isolation/isolation.mjs" "$ROOT")" || fail "dedicated infrastructure verification failed"
# Pin every call to the local daemon; never inherit a remote Docker context.
docker() { command docker --host unix:///var/run/docker.sock "$@"; }
compose() { docker compose --project-name aera-production --env-file /dev/null -f "$COMPOSE_FILE" "$@"; }
compose version >/dev/null
[[ -f "$COMPOSE_FILE" ]] || fail "compose file not found: $COMPOSE_FILE"

rollback_tag=""
old_image_id="$(docker image inspect aera-app:prod --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$old_image_id" ]]; then
  rollback_tag="aera-app:rollback-$(date -u +%Y%m%dT%H%M%SZ)"
  docker tag "$old_image_id" "$rollback_tag"
  printf 'deploy: preserved previous image as %s\n' "$rollback_tag"
fi
printf 'deploy: building %s at %s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
compose build --pull migrate

printf 'deploy: starting production stack\n'
compose up -d --remove-orphans

service_health() {
  local service="$1" container_id
  container_id="$(compose ps -q "$service" 2>/dev/null || true)"
  [[ -n "$container_id" ]] || return 0
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true
}

attempts=$(( (WAIT_SECONDS + 1) / 2 ))
last_health=""
api_health=""
worker_health=""
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  api_health="$(service_health api)"
  worker_health="$(service_health worker)"
  last_health="$(curl --fail --silent --show-error --max-time 5 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)"
  if [[ "$api_health" == "healthy" && "$worker_health" == "healthy" &&
    "$last_health" == *'"status":"ok"'* && "$last_health" == *"\"commitSha\":\"$sha\""* ]]; then
    printf 'deploy: api=healthy worker=healthy commitSha=%s\n' "$sha"
    compose ps
    exit 0
  fi
  sleep 2
done
printf 'deploy: health did not converge to %s within %ss (api=%s worker=%s)\n' "$sha" "$WAIT_SECONDS" "${api_health:-missing}" "${worker_health:-missing}" >&2
if [[ -n "$last_health" ]]; then
  printf 'deploy: last health payload: %s\n' "$last_health" >&2
fi
compose ps >&2 || true

if [[ -n "$rollback_tag" ]]; then
  printf 'deploy: previous image is preserved as %s\n' "$rollback_tag" >&2
  printf 'deploy: do not roll application code back automatically after migrations; assess schema compatibility first\n' >&2
fi

exit 1
