#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy/deploy.sh"
FAKE_SHA="0123456789abcdef0123456789abcdef01234567"
TEMP="$(mktemp -d)"
BIN="$TEMP/bin"
LOG="$TEMP/docker.log"
mkdir -p "$BIN"

cleanup() {
  rm -rf "$TEMP"
}
trap cleanup EXIT

fail() {
  printf 'test:production-deploy: ERROR: %s\n' "$*" >&2
  exit 1
}
cat >"$BIN/git" <<'EOF'
#!/usr/bin/env bash
if [[ "$1 $2" == "status --porcelain" ]]; then exit 0; fi
if [[ "$1 $2" == "rev-parse HEAD" ]]; then
  printf '%s\n' '0123456789abcdef0123456789abcdef01234567'
  exit 0
fi
exit 2
EOF

cat >"$BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "${MOCK_HEALTH_BODY:-{\"status\":\"ok\",\"check\":\"ready\",\"commitSha\":\"0123456789abcdef0123456789abcdef01234567\"}}"
EOF
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$MOCK_DOCKER_LOG"
[[ "$1" == "--host" && "$2" == "unix:///var/run/docker.sock" ]] || exit 9
shift 2

if [[ "$1" == "compose" && "${@: -1}" == "version" ]]; then exit 0; fi
if [[ "$1 $2" == "image inspect" ]]; then
  printf '%s\n' 'sha256:previous'
  exit 0
fi
if [[ "$1" == "tag" ]]; then exit 0; fi
if [[ "$1" == "inspect" ]]; then
  container="${@: -1}"
  if [[ "$container" == "mock-api" ]]; then
    printf '%s\n' "${MOCK_API_HEALTH:-healthy}"
  else
    printf '%s\n' "${MOCK_WORKER_HEALTH:-healthy}"
  fi
  exit 0
fi
if [[ "$1" == "compose" ]]; then
  if [[ "$*" == *"ps -q api"* ]]; then printf '%s\n' 'mock-api'; exit 0; fi
  if [[ "$*" == *"ps -q worker"* ]]; then printf '%s\n' 'mock-worker'; exit 0; fi
  exit 0
fi
exit 2
EOF

chmod +x "$BIN/git" "$BIN/curl" "$BIN/docker"

# Real guard on this unprovisioned test host must reject BEFORE any Docker call.
: >"$LOG"
set +e
PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" bash "$DEPLOY" >"$TEMP/blocked.log" 2>&1
blocked_code=$?
set -e
[[ "$blocked_code" -ne 0 ]] || fail "unprovisioned host accepted"
grep -q 'AERA isolation preflight failed' "$TEMP/blocked.log" || fail "real preflight was not reached"
[[ ! -s "$LOG" ]] || fail "Docker was called on unprovisioned host"

# Mock ONLY for the subsequent health/SHA contract scenarios.
cat >"$BIN/node" <<'EOF'
#!/usr/bin/env bash
printf '%s' 'https://aera.test/v1/health/ready'
EOF
chmod +x "$BIN/node"

run_deploy() {
  PATH="$BIN:$PATH" \
    MOCK_DOCKER_LOG="$LOG" \
    AERA_DEPLOY_WAIT_SECONDS=1 \
    "$DEPLOY"
}
: >"$LOG"
happy="$(run_deploy 2>&1)" || {
  printf '%s\n' "$happy" >&2
  fail "happy path failed"
}
[[ "$happy" == *"api=healthy worker=healthy commitSha=$FAKE_SHA"* ]] ||
  fail "happy path did not verify both services and exact SHA"
grep -q "build --pull migrate" "$LOG" || fail "happy path never built the image"
grep -q "up -d --remove-orphans" "$LOG" || fail "happy path never started the stack"

: >"$LOG"
set +e
mismatch="$(
  PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" AERA_BUILD_SHA=ffffffffffffffffffffffffffffffffffffffff \
    AERA_DEPLOY_WAIT_SECONDS=1 "$DEPLOY" 2>&1
)"
mismatch_code=$?
set -e
[[ "$mismatch_code" -ne 0 ]] || fail "mismatched AERA_BUILD_SHA was accepted"
[[ "$mismatch" == *"must exactly match git HEAD"* ]] ||
  fail "mismatched SHA did not report the expected error"
[[ ! -s "$LOG" ]] || fail "Docker was called before the SHA mismatch was rejected"

: >"$LOG"
set +e
unhealthy="$(
  PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" MOCK_WORKER_HEALTH=starting \
    AERA_DEPLOY_WAIT_SECONDS=1 "$DEPLOY" 2>&1
)"
unhealthy_code=$?
set -e
[[ "$unhealthy_code" -ne 0 ]] || fail "unhealthy worker was accepted"
[[ "$unhealthy" == *"worker=starting"* ]] ||
  fail "unhealthy worker status was not surfaced"

printf 'test:production-deploy ok\n'
