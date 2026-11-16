#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy/deploy.sh"
FAKE_SHA="0123456789abcdef0123456789abcdef01234567"
TEMP="$(mktemp -d)"
BIN="$TEMP/bin"
LOG="$TEMP/docker.log"
LOCK="$TEMP/deploy.lock"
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
printf '%s\n' "${MOCK_HEALTH_BODY:-{\"status\":\"ok\",\"commitSha\":\"0123456789abcdef0123456789abcdef01234567\"}}"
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
  # Keep the env files the runtime override hands to the services; deploy deletes them on exit.
  if [[ -n "${MOCK_ENV_CAPTURE:-}" && "$*" == *"up -d"* ]]; then
    for arg in "$@"; do
      [[ "$arg" == */aera-runtime.*.yml ]] || continue
      grep -Eo '/[A-Za-z0-9_./-]+/aera-runtime-[a-z]+\.[A-Za-z0-9]+\.env' "$arg" | sort -u | xargs -r cat >"$MOCK_ENV_CAPTURE"
      # The shared file also reaches the worker; API-only keys must never appear in it.
      grep -Eo '/[A-Za-z0-9_./-]+/aera-runtime-shared\.[A-Za-z0-9]+\.env' "$arg" | sort -u | xargs -r cat >"$MOCK_ENV_CAPTURE.shared"
    done
  fi
  if [[ "$*" == *"ps -q api"* ]]; then printf '%s\n' 'mock-api'; exit 0; fi
  if [[ "$*" == *"ps -q worker"* ]]; then printf '%s\n' 'mock-worker'; exit 0; fi
  exit 0
fi
exit 2
EOF
cat >"$BIN/flock" <<'EOF'
#!/usr/bin/env bash
[[ "${MOCK_FLOCK_BLOCKED:-0}" != "1" ]]
EOF

chmod +x "$BIN/git" "$BIN/curl" "$BIN/docker" "$BIN/flock"

# Real guard on this unprovisioned test host must reject BEFORE any Docker call.
: >"$LOG"
set +e
PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" AERA_DEPLOY_LOCK_FILE="$LOCK" bash "$DEPLOY" >"$TEMP/blocked.log" 2>&1
blocked_code=$?
set -e
[[ "$blocked_code" -ne 0 ]] || fail "unprovisioned host accepted"
grep -q 'AERA isolation preflight failed' "$TEMP/blocked.log" || fail "real preflight was not reached"
[[ ! -s "$LOG" ]] || fail "Docker was called on unprovisioned host"

# Mock ONLY for the subsequent health/SHA contract scenarios.
cat >"$BIN/node" <<'EOF'
#!/usr/bin/env bash
printf '%s' 'https://aera.test/v1/health'
EOF
chmod +x "$BIN/node"

# A concurrent deploy must fail before any Docker mutation.
: >"$LOG"
set +e
locked="$(
  PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" MOCK_FLOCK_BLOCKED=1 \
    AERA_DEPLOY_LOCK_FILE="$LOCK" AERA_DEPLOY_WAIT_SECONDS=1 bash "$DEPLOY" 2>&1
)"
locked_code=$?
set -e
[[ "$locked_code" -ne 0 ]] || fail "concurrent deploy was accepted"
[[ "$locked" == *"another production deployment is already running"* ]] ||
  fail "concurrent deploy did not report the lock conflict"
[[ ! -s "$LOG" ]] || fail "Docker was called after deployment lock rejection"

run_deploy() {
  PATH="$BIN:$PATH" \
    MOCK_DOCKER_LOG="$LOG" \
    AERA_DEPLOY_LOCK_FILE="$LOCK" \
    AERA_DEPLOY_WAIT_SECONDS=1 \
    bash "$DEPLOY"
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
  PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" AERA_DEPLOY_LOCK_FILE="$LOCK" \
    AERA_BUILD_SHA=ffffffffffffffffffffffffffffffffffffffff \
    AERA_DEPLOY_WAIT_SECONDS=1 bash "$DEPLOY" 2>&1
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
    AERA_DEPLOY_LOCK_FILE="$LOCK" AERA_DEPLOY_WAIT_SECONDS=1 bash "$DEPLOY" 2>&1
)"
unhealthy_code=$?
set -e
[[ "$unhealthy_code" -ne 0 ]] || fail "unhealthy worker was accepted"
[[ "$unhealthy" == *"worker=starting"* ]] ||
  fail "unhealthy worker status was not surfaced"

# Optional OAuth clients from the runtime env reach the services only as whole sets.
RUNTIME_ENV="$TEMP/runtime.env"
CAPTURE="$TEMP/captured.env"
write_runtime_env() {
  {
    printf '%s\n' 'AERA_OAUTH_STATE_SECRET=state-secret-state-secret-state-secret' \
      'GOOGLE_ANALYTICS_CLIENT_ID=ga-id' 'GOOGLE_ANALYTICS_CLIENT_SECRET=ga-secret' \
      'GOOGLE_ANALYTICS_REDIRECT_URI=https://api.aera.test/v1/oauth/callback/google-analytics'
    printf '%s\n' "$@"
  } >"$RUNTIME_ENV"
  chmod 600 "$RUNTIME_ENV"
}
run_runtime_deploy() {
  PATH="$BIN:$PATH" MOCK_DOCKER_LOG="$LOG" MOCK_ENV_CAPTURE="$CAPTURE" \
    AERA_DEPLOY_LOCK_FILE="$LOCK" AERA_DEPLOY_WAIT_SECONDS=1 \
    AERA_RUNTIME_ENV_FILE="$RUNTIME_ENV" bash "$DEPLOY"
}

write_runtime_env 'YANDEX_METRICA_CLIENT_ID=ym-id' 'YANDEX_METRICA_CLIENT_SECRET=ym-secret' \
  'YANDEX_METRICA_REDIRECT_URI=https://aera.test/api/connect/callback/yandex_metrica' \
  'GOOGLE_ADS_CLIENT_ID=ga-ads-id' 'GOOGLE_ADS_CLIENT_SECRET=ga-ads-secret' \
  'GOOGLE_ADS_REDIRECT_URI=https://aera.test/api/connect/callback/google-ads' \
  'GOOGLE_ADS_DEVELOPER_TOKEN=dev-token' 'UNRELATED_SECRET=never-copied' \
  'PLANFIX_CLIENT_ID=pf-id' 'PLANFIX_CLIENT_SECRET=pf-secret' \
  'PLANFIX_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/planfix' \
  'INTERCOM_CLIENT_ID=fa086577-6da6-49b5-a338-111111111111' \
  'INTERCOM_CLIENT_SECRET=intercom-fixture-secret' \
  'INTERCOM_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/intercom' \
  'HUBSPOT_CLIENT_ID=' 'HUBSPOT_CLIENT_SECRET=' 'HUBSPOT_REDIRECT_URI='
: >"$LOG"
: >"$CAPTURE"
oauth="$(run_runtime_deploy 2>&1)" || {
  printf '%s\n' "$oauth" >&2
  fail "OAuth runtime env deploy failed"
}
[[ "$oauth" == *"OAuth clients: GOOGLE_ANALYTICS YANDEX_DIRECT"* ]] && fail "unset client reported"
[[ "$oauth" == *"OAuth clients: GOOGLE_ANALYTICS YANDEX_METRICA GOOGLE_ADS PLANFIX INTERCOM, WooCommerce keys: disabled)"* ]] ||
  fail "configured OAuth clients were not reported"
for key in YANDEX_METRICA_CLIENT_ID YANDEX_METRICA_CLIENT_SECRET YANDEX_METRICA_REDIRECT_URI \
  GOOGLE_ADS_CLIENT_ID GOOGLE_ADS_CLIENT_SECRET GOOGLE_ADS_REDIRECT_URI GOOGLE_ADS_DEVELOPER_TOKEN \
  PLANFIX_CLIENT_ID PLANFIX_CLIENT_SECRET PLANFIX_REDIRECT_URI \
  INTERCOM_CLIENT_ID INTERCOM_CLIENT_SECRET INTERCOM_REDIRECT_URI \
  GOOGLE_ANALYTICS_CLIENT_ID AERA_OAUTH_STATE_SECRET; do
  grep -q "^${key}=" "$CAPTURE" || fail "$key did not reach the services"
done
grep -q '^UNRELATED_SECRET=' "$CAPTURE" && fail "an unlisted runtime key reached the services"
grep -q '^HUBSPOT_' "$CAPTURE" && fail "a blank placeholder client reached the services"
grep -q '^WOOCOMMERCE_' "$CAPTURE" && fail "unset WooCommerce URLs reached the services"

# WooCommerce one-click key URLs reach the API only, and only as a pair.
write_runtime_env 'WOOCOMMERCE_CALLBACK_URL=https://api.aera.test/v1/sources/oauth/woocommerce/keys' \
  'WOOCOMMERCE_RETURN_URL=https://aera.test/api/connect/callback/woocommerce'
: >"$LOG"
: >"$CAPTURE"
woo="$(run_runtime_deploy 2>&1)" || {
  printf '%s\n' "$woo" >&2
  fail "WooCommerce runtime env deploy failed"
}
[[ "$woo" == *"WooCommerce keys: enabled"* ]] || fail "WooCommerce keys were not reported"
for key in WOOCOMMERCE_CALLBACK_URL WOOCOMMERCE_RETURN_URL; do
  grep -q "^${key}=https://" "$CAPTURE" || fail "$key did not reach the API"
  grep -q "^${key}=" "$CAPTURE.shared" && fail "$key reached the worker"
done

# Wazzup Label uses partner Basic, not a generic OAuth client-secret. All four
# credentials may reach API only and must never be copied to the shared worker env.
write_runtime_env 'WAZZUP_LABEL_CLIENT_ID=39046f76-9d3e-4295-830b-6bd426b52b23' \
  'WAZZUP_LABEL_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/wazzup' \
  'WAZZUP_LABEL_PARTNER_EMAIL=partner@example.invalid' \
  'WAZZUP_LABEL_PARTNER_PASSWORD=fixture-only-not-real'
: >"$LOG"
: >"$CAPTURE"
wazzup="$(run_runtime_deploy 2>&1)" || {
  printf '%s\n' "$wazzup" >&2
  fail "Wazzup Label protected runtime env deploy failed"
}
[[ "$wazzup" == *"Wazzup Label partner credentials staged for API only: yes"* ]] ||
  fail "Wazzup Label runtime readiness was not reported"
for key in WAZZUP_LABEL_CLIENT_ID WAZZUP_LABEL_REDIRECT_URI \
  WAZZUP_LABEL_PARTNER_EMAIL WAZZUP_LABEL_PARTNER_PASSWORD; do
  grep -q "^${key}=" "$CAPTURE" || fail "$key did not reach the API"
  grep -q "^${key}=" "$CAPTURE.shared" && fail "$key was leaked to the worker"
done

# AI unit prices and operator ids reach the API only, and only when set.
write_runtime_env 'AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS=50' 'AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS=150' \
  'AI_PRICE_STT_PER_MINUTE_KOPECKS=120' 'AERA_OPERATOR_USER_IDS=user_op' 'AI_PRICE_UNKNOWN=1'
: >"$LOG"
: >"$CAPTURE"
ai="$(run_runtime_deploy 2>&1)" || {
  printf '%s\n' "$ai" >&2
  fail "AI spend runtime env deploy failed"
}
[[ "$ai" == *"AI spend settings: 4"* ]] || fail "AI spend settings were not reported"
for key in AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS \
  AI_PRICE_STT_PER_MINUTE_KOPECKS AERA_OPERATOR_USER_IDS; do
  grep -q "^${key}=" "$CAPTURE" || fail "$key did not reach the API"
  grep -q "^${key}=" "$CAPTURE.shared" && fail "$key reached the worker"
done
grep -q '^AI_PRICE_UNKNOWN=' "$CAPTURE" && fail "an unlisted AI key reached the services"

expect_runtime_rejection() {
  local expected="$1"
  shift
  write_runtime_env "$@"
  : >"$LOG"
  set +e
  local output
  output="$(run_runtime_deploy 2>&1)"
  local code=$?
  set -e
  [[ "$code" -ne 0 ]] || fail "runtime env accepted: $expected"
  [[ "$output" == *"$expected"* ]] || fail "runtime env did not report: $expected"
  [[ ! -s "$LOG" ]] || fail "Docker was called before rejecting: $expected"
}
expect_runtime_rejection 'must set AMOCRM_CLIENT_ID, AMOCRM_CLIENT_SECRET and AMOCRM_REDIRECT_URI together' \
  'AMOCRM_CLIENT_ID=amo-id' 'AMOCRM_CLIENT_SECRET=amo-secret'
expect_runtime_rejection 'must set AMOCRM_CLIENT_ID, AMOCRM_CLIENT_SECRET and AMOCRM_REDIRECT_URI together' \
  'AMOCRM_CLIENT_ID=amo-id' 'AMOCRM_CLIENT_SECRET=amo-secret' 'AMOCRM_REDIRECT_URI= '
expect_runtime_rejection 'exactly one GOOGLE_ADS_DEVELOPER_TOKEN' \
  'GOOGLE_ADS_CLIENT_ID=i' 'GOOGLE_ADS_CLIENT_SECRET=s' 'GOOGLE_ADS_REDIRECT_URI=https://aera.test/cb' \
  'GOOGLE_ADS_DEVELOPER_TOKEN='
expect_runtime_rejection 'must set PLANFIX_CLIENT_ID, PLANFIX_CLIENT_SECRET and PLANFIX_REDIRECT_URI together' \
  'PLANFIX_CLIENT_ID=pf-id' 'PLANFIX_CLIENT_SECRET=pf-secret'
expect_runtime_rejection 'must set PLANFIX_CLIENT_ID, PLANFIX_CLIENT_SECRET and PLANFIX_REDIRECT_URI together' \
  'PLANFIX_CLIENT_ID=pf-id' 'PLANFIX_CLIENT_SECRET=pf-secret' 'PLANFIX_REDIRECT_URI= '
expect_runtime_rejection 'at most one PLANFIX_CLIENT_ID' \
  'PLANFIX_CLIENT_ID=pf-one' 'PLANFIX_CLIENT_ID=pf-two' 'PLANFIX_CLIENT_SECRET=secret' \
  'PLANFIX_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/planfix'
expect_runtime_rejection 'must set INTERCOM_CLIENT_ID, INTERCOM_CLIENT_SECRET and INTERCOM_REDIRECT_URI together' \
  'INTERCOM_CLIENT_ID=client' 'INTERCOM_CLIENT_SECRET=secret'
expect_runtime_rejection 'must set INTERCOM_CLIENT_ID, INTERCOM_CLIENT_SECRET and INTERCOM_REDIRECT_URI together' \
  'INTERCOM_CLIENT_ID=client' 'INTERCOM_CLIENT_SECRET=secret' 'INTERCOM_REDIRECT_URI= '
expect_runtime_rejection 'at most one INTERCOM_CLIENT_ID' \
  'INTERCOM_CLIENT_ID=one' 'INTERCOM_CLIENT_ID=two' 'INTERCOM_CLIENT_SECRET=secret' \
  'INTERCOM_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/intercom'
expect_runtime_rejection 'at most one VK_ADS_CLIENT_ID' \
  'VK_ADS_CLIENT_ID=a' 'VK_ADS_CLIENT_ID=b' 'VK_ADS_CLIENT_SECRET=s' 'VK_ADS_REDIRECT_URI=https://aera.test/cb'
expect_runtime_rejection 'exactly one GOOGLE_ADS_DEVELOPER_TOKEN' \
  'GOOGLE_ADS_CLIENT_ID=i' 'GOOGLE_ADS_CLIENT_SECRET=s' 'GOOGLE_ADS_REDIRECT_URI=https://aera.test/cb'
expect_runtime_rejection 'GOOGLE_ADS_DEVELOPER_TOKEN requires the GOOGLE_ADS OAuth client' \
  'GOOGLE_ADS_DEVELOPER_TOKEN=dev-token'
expect_runtime_rejection 'Wazzup Label requires client ID, exact redirect URI, partner email and partner password together' \
  'WAZZUP_LABEL_CLIENT_ID=39046f76-9d3e-4295-830b-6bd426b52b23'
expect_runtime_rejection 'Wazzup Label requires client ID, exact redirect URI, partner email and partner password together' \
  'WAZZUP_LABEL_CLIENT_ID=39046f76-9d3e-4295-830b-6bd426b52b23' \
  'WAZZUP_LABEL_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/wazzup' \
  'WAZZUP_LABEL_PARTNER_EMAIL=partner@example.invalid' 'WAZZUP_LABEL_PARTNER_PASSWORD='
expect_runtime_rejection 'Wazzup Label redirect URI must be the exact registered website callback' \
  'WAZZUP_LABEL_CLIENT_ID=39046f76-9d3e-4295-830b-6bd426b52b23' \
  'WAZZUP_LABEL_REDIRECT_URI=https://attacker.invalid/callback' \
  'WAZZUP_LABEL_PARTNER_EMAIL=partner@example.invalid' 'WAZZUP_LABEL_PARTNER_PASSWORD=fixture-only-not-real'
expect_runtime_rejection 'at most one WAZZUP_LABEL_PARTNER_PASSWORD' \
  'WAZZUP_LABEL_CLIENT_ID=39046f76-9d3e-4295-830b-6bd426b52b23' \
  'WAZZUP_LABEL_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/wazzup' \
  'WAZZUP_LABEL_PARTNER_EMAIL=partner@example.invalid' \
  'WAZZUP_LABEL_PARTNER_PASSWORD=one-fixture' 'WAZZUP_LABEL_PARTNER_PASSWORD=second-fixture'
expect_runtime_rejection 'must set WOOCOMMERCE_CALLBACK_URL and WOOCOMMERCE_RETURN_URL together' \
  'WOOCOMMERCE_CALLBACK_URL=https://api.aera.test/v1/sources/oauth/woocommerce/keys' \
  'WOOCOMMERCE_RETURN_URL= '
expect_runtime_rejection 'at most one AI_PRICE_STT_PER_MINUTE_KOPECKS' \
  'AI_PRICE_STT_PER_MINUTE_KOPECKS=1' 'AI_PRICE_STT_PER_MINUTE_KOPECKS=2'
expect_runtime_rejection 'at most one WOOCOMMERCE_RETURN_URL' \
  'WOOCOMMERCE_CALLBACK_URL=https://api.aera.test/v1/sources/oauth/woocommerce/keys' \
  'WOOCOMMERCE_RETURN_URL=https://a.test/cb' 'WOOCOMMERCE_RETURN_URL=https://b.test/cb'

# Only an explicitly enabled trusted-device server guard reaches the API, never worker.
write_runtime_env 'AERA_QUICK_ACCESS_ENFORCED=true'
: >"$LOG"
: >"$CAPTURE"
quick_access="$(run_runtime_deploy 2>&1)" || {
  printf '%s\n' "$quick_access" >&2
  fail "trusted quick-access runtime env deploy failed"
}
[[ "$quick_access" == *"Website quick-access server guard: enabled"* ]] ||
  fail "enabled PIN server guard was not reported"
grep -Fxq 'AERA_QUICK_ACCESS_ENFORCED=true' "$CAPTURE" ||
  fail "quick-access server guard did not reach the API"
grep -q '^AERA_QUICK_ACCESS_ENFORCED=' "$CAPTURE.shared" &&
  fail "quick-access server guard reached the worker"
expect_runtime_rejection 'AERA_QUICK_ACCESS_ENFORCED must be true or false' \
  'AERA_QUICK_ACCESS_ENFORCED=enabled'
expect_runtime_rejection 'at most one AERA_QUICK_ACCESS_ENFORCED' \
  'AERA_QUICK_ACCESS_ENFORCED=true' 'AERA_QUICK_ACCESS_ENFORCED=false'

# A private existing 0700 runtime directory bypasses /tmp per-user quota without
# logging or leaking credentials and is removed of transient secrets after exit.
PRIVATE_RUNTIME_DIR="$TEMP/private-runtime"
mkdir -m 700 "$PRIVATE_RUNTIME_DIR"
write_runtime_env 'YANDEX_METRICA_CLIENT_ID=ym-private-id' 'YANDEX_METRICA_CLIENT_SECRET=ym-private-secret' \
  'YANDEX_METRICA_REDIRECT_URI=https://aera.test/api/connect/callback/yandex_metrica'
: >"$CAPTURE"
private="$(AERA_DEPLOY_TMP_DIR="$PRIVATE_RUNTIME_DIR" run_runtime_deploy 2>&1)" || {
  printf '%s\n' "$private" >&2
  fail "owner-private runtime directory was rejected"
}
grep -q '^YANDEX_METRICA_CLIENT_SECRET=ym-private-secret$' "$CAPTURE" ||
  fail "private runtime directory did not pass the OAuth client to the API"
[[ -z "$(ls -A "$PRIVATE_RUNTIME_DIR")" ]] ||
  fail "owner-private runtime files were not removed"
chmod 755 "$PRIVATE_RUNTIME_DIR"
set +e
unsafe="$(AERA_DEPLOY_TMP_DIR="$PRIVATE_RUNTIME_DIR" run_runtime_deploy 2>&1)"
unsafe_code=$?
set -e
[[ "$unsafe_code" -ne 0 && "$unsafe" == *"must be owned by the deploy user with mode 700"* ]] ||
  fail "insecure private runtime directory was not rejected"
chmod 700 "$PRIVATE_RUNTIME_DIR"

printf 'test:production-deploy ok\n'
