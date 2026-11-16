#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/infra/docker/compose.yml"
PUBLIC_HEALTH_URL=""
WAIT_SECONDS="${AERA_DEPLOY_WAIT_SECONDS:-120}"
LOCK_FILE="${AERA_DEPLOY_LOCK_FILE:-/tmp/aera-production-deploy.lock}"
RUNTIME_ENV_FILE="${AERA_RUNTIME_ENV_FILE:-/home/aera-deploy/.config/aera/runtime.env}"
RUNTIME_SHARED_ENV_FILE=""
RUNTIME_API_ENV_FILE=""
RUNTIME_COMPOSE_FILE=""
RUNTIME_TEMP_DIR="${AERA_DEPLOY_TMP_DIR:-/tmp}"

fail() { printf 'deploy: ERROR: %s\n' "$*" >&2; exit 1; }
cleanup_runtime_files() { [[ -z "$RUNTIME_SHARED_ENV_FILE" ]] || rm -f "$RUNTIME_SHARED_ENV_FILE"; [[ -z "$RUNTIME_API_ENV_FILE" ]] || rm -f "$RUNTIME_API_ENV_FILE"; [[ -z "$RUNTIME_COMPOSE_FILE" ]] || rm -f "$RUNTIME_COMPOSE_FILE"; }
trap cleanup_runtime_files EXIT
for command_name in git docker curl node flock grep mktemp stat; do command -v "$command_name" >/dev/null 2>&1 || fail "$command_name is required"; done
# /tmp is quota-limited on some VPS hosts; a private owner-managed directory is allowed.
# Override must be an existing, non-symlink absolute path owned by this user with mode 0700.
if [[ "$RUNTIME_TEMP_DIR" != "/tmp" ]]; then
  [[ "$RUNTIME_TEMP_DIR" =~ ^/[A-Za-z0-9_./-]+$ && -d "$RUNTIME_TEMP_DIR" && ! -L "$RUNTIME_TEMP_DIR" ]] ||
    fail "AERA_DEPLOY_TMP_DIR must be an existing safe absolute directory"
  [[ "$(stat -c %a "$RUNTIME_TEMP_DIR")" == "700" &&
     "$(stat -c %u "$RUNTIME_TEMP_DIR")" == "$(id -u)" ]] ||
    fail "AERA_DEPLOY_TMP_DIR must be owned by the deploy user with mode 700"
fi
exec 9>"$LOCK_FILE" || fail "cannot open deployment lock: $LOCK_FILE"
flock -n 9 || fail "another production deployment is already running"
cd "$ROOT"
dirty="$(git status --porcelain)"
if [[ -n "$dirty" ]]; then printf '%s\n' "$dirty" >&2; fail "refusing production deploy from a dirty worktree"; fi
head_sha="$(git rev-parse HEAD | tr 'A-F' 'a-f')"
[[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || fail "git HEAD is not a full 40-character SHA"
if [[ -n "${AERA_BUILD_SHA:-}" ]]; then requested_sha="$(printf '%s' "$AERA_BUILD_SHA" | tr 'A-F' 'a-f')"; [[ "$requested_sha" == "$head_sha" ]] || fail "AERA_BUILD_SHA must exactly match git HEAD ($head_sha)"; fi
sha="$head_sha"
export AERA_BUILD_SHA="$sha"
PUBLIC_HEALTH_URL="$(node "$ROOT/infra/isolation/isolation.mjs" "$ROOT")" || fail "dedicated infrastructure verification failed"

prepare_runtime_env() {
  [[ -f "$RUNTIME_ENV_FILE" ]] || { printf 'deploy: runtime env not present; using base production env only\n'; return 0; }
  [[ -r "$RUNTIME_ENV_FILE" ]] || fail "runtime env is not readable: $RUNTIME_ENV_FILE"
  [[ "$(stat -c '%a' "$RUNTIME_ENV_FILE")" == "600" ]] || fail "runtime env must have mode 600: $RUNTIME_ENV_FILE"

  local shared_keys=(AERA_OAUTH_STATE_SECRET GOOGLE_ANALYTICS_CLIENT_ID GOOGLE_ANALYTICS_CLIENT_SECRET GOOGLE_ANALYTICS_REDIRECT_URI)
  local api_keys=(CLOUDRU_API_KEY AERA_LLM_FAST_MODEL AERA_LLM_QUALITY_MODEL)
  local max_keys=(AERA_MAX_BOT_TOKEN AERA_MAX_BOT_USERNAME AERA_MAX_WEBHOOK_SECRET AERA_MAX_PUBLIC_BASE_URL)
  local payment_keys=(AERA_TBANK_CHECKOUT_ENABLED AERA_TBANK_TERMINAL_KEY AERA_TBANK_PASSWORD AERA_TBANK_NOTIFICATION_URL AERA_TBANK_SUCCESS_URL AERA_TBANK_FAIL_URL AERA_TBANK_RECEIPTS_ENABLED AERA_TBANK_RECEIPT_TAXATION AERA_TBANK_RECEIPT_VAT AERA_CLOUDPAYMENTS_CHECKOUT_ENABLED AERA_CLOUDPAYMENTS_PUBLIC_ID AERA_CLOUDPAYMENTS_API_SECRET AERA_CLOUDPAYMENTS_SUCCESS_URL AERA_CLOUDPAYMENTS_FAIL_URL AERA_PRODAMUS_CHECKOUT_ENABLED AERA_PRODAMUS_FORM_URL AERA_PRODAMUS_SECRET_KEY AERA_PRODAMUS_NOTIFICATION_URL AERA_PRODAMUS_SUCCESS_URL AERA_PRODAMUS_RETURN_URL)
  local oauth_prefixes=(AMOCRM KOMMO BITRIX24 YANDEX_DIRECT YANDEX_METRICA VK_ADS GOOGLE_ADS HUBSPOT PIPEDRIVE ZENDESK_SELL KEAP ECWID META_ADS AIRTABLE SHOPIFY PLANFIX INTERCOM)
  local sandbox_keys=(BITRIX24_TEST_PORTAL BITRIX24_TEST_WORKSPACE_ID)
  # Vendor signing secret is confined to API-only runtime.
  local moysklad_vendor_keys=(AERA_MOYSKLAD_VENDOR_APP_ID AERA_MOYSKLAD_VENDOR_APP_UID AERA_MOYSKLAD_VENDOR_SECRET_KEY)
  local woocommerce_keys=(WOOCOMMERCE_CALLBACK_URL WOOCOMMERCE_RETURN_URL)
  # Wazzup Label uses a partner Basic account, not CLIENT_SECRET OAuth and not shared worker credentials.
  local wazzup_label_keys=(WAZZUP_LABEL_CLIENT_ID WAZZUP_LABEL_REDIRECT_URI WAZZUP_LABEL_PARTNER_EMAIL WAZZUP_LABEL_PARTNER_PASSWORD)
  local mcp_oauth_keys=(AERA_MCP_OAUTH_ISSUER AERA_MCP_OAUTH_CONSENT_URL)
  # Owner-approved feature flags (CRM actions #348, MoySklad archive #368). Off unless set to true.
  local flag_keys=(AERA_CRM_WRITES_ENABLED AERA_MOYSKLAD_ARCHIVE_ENABLED AERA_MOYSKLAD_ARCHIVE_AUTOSYNC_ENABLED AERA_ASK_VOICE_STT_ENABLED)
  local ai_spend_keys=(AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS AI_PRICE_STT_PER_MINUTE_KOPECKS AERA_OPERATOR_USER_IDS)
  local oauth_keys=() oauth_names=() prefix suffix present woocommerce_count=0 mcp_oauth_count=0 wazzup_label_count=0
  local key count cloudru_count model_count payment_count=0 max_count=0 ai_spend_count=0 vendor_count=0 quick_access_count=0

  for key in "${shared_keys[@]}"; do count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" == "1" ]] || fail "runtime env must contain exactly one $key"; done
  for key in "${api_keys[@]}"; do count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"; done
  for key in "${max_keys[@]}"; do
    count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"
    [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"
    count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"
    max_count="$(( max_count + count ))"
  done
  [[ "$max_count" == "0" || "$max_count" == "4" ]] || fail "runtime env must set all four AERA_MAX_* values together"
  for key in "${payment_keys[@]}"; do count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"; payment_count="$(( payment_count + count ))"; done
  for prefix in "${oauth_prefixes[@]}"; do
    present=0
    for suffix in CLIENT_ID CLIENT_SECRET REDIRECT_URI; do count="$(grep -c "^${prefix}_${suffix}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one ${prefix}_${suffix}"; count="$(grep -c "^${prefix}_${suffix}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"; present="$(( present + count ))"; done
    [[ "$present" == "0" ]] && continue
    [[ "$present" == "3" ]] || fail "runtime env must set ${prefix}_CLIENT_ID, ${prefix}_CLIENT_SECRET and ${prefix}_REDIRECT_URI together"
    oauth_keys+=("${prefix}_CLIENT_ID" "${prefix}_CLIENT_SECRET" "${prefix}_REDIRECT_URI"); oauth_names+=("$prefix")
  done
  local sandbox_count=0
  for key in "${sandbox_keys[@]}"; do
    count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"
    [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"
    count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"
    sandbox_count="$((sandbox_count + count))"
  done
  [[ "$sandbox_count" == 0 || "$sandbox_count" == 2 ]] || fail "Bitrix24 sandbox requires both portal and workspace ID"
  for key in "${moysklad_vendor_keys[@]}"; do
    count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"
    [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"
    count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"
    vendor_count="$(( vendor_count + count ))"
  done
  [[ "$vendor_count" == 0 || "$vendor_count" == 3 ]] || fail "MoySklad Vendor requires all three API-only keys together"
  count="$(grep -c '^GOOGLE_ADS_DEVELOPER_TOKEN=' "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one GOOGLE_ADS_DEVELOPER_TOKEN"
  count="$(grep -c '^GOOGLE_ADS_DEVELOPER_TOKEN=.*[^[:space:]]' "$RUNTIME_ENV_FILE" || true)"
  if [[ " ${oauth_names[*]} " == *" GOOGLE_ADS "* ]]; then [[ "$count" == "1" ]] || fail "runtime env must contain exactly one GOOGLE_ADS_DEVELOPER_TOKEN"; oauth_keys+=(GOOGLE_ADS_DEVELOPER_TOKEN); else [[ "$count" == "0" ]] || fail "GOOGLE_ADS_DEVELOPER_TOKEN requires the GOOGLE_ADS OAuth client"; fi
  for key in "${woocommerce_keys[@]}"; do count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"; count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"; woocommerce_count="$(( woocommerce_count + count ))"; done
  [[ "$woocommerce_count" == "0" || "$woocommerce_count" == "2" ]] || fail "runtime env must set WOOCOMMERCE_CALLBACK_URL and WOOCOMMERCE_RETURN_URL together"
  for key in "${wazzup_label_keys[@]}"; do
    count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"
    [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"
    count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"
    wazzup_label_count="$((wazzup_label_count + count))"
  done
  [[ "$wazzup_label_count" == "0" || "$wazzup_label_count" == "4" ]] ||
    fail "Wazzup Label requires client ID, exact redirect URI, partner email and partner password together"
  if [[ "$wazzup_label_count" == "4" ]]; then
    grep -Fxq 'WAZZUP_LABEL_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/wazzup' "$RUNTIME_ENV_FILE" ||
      fail "Wazzup Label redirect URI must be the exact registered website callback"
  fi
  for key in "${mcp_oauth_keys[@]}"; do count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"; count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"; mcp_oauth_count="$(( mcp_oauth_count + count ))"; done
  [[ "$mcp_oauth_count" == "0" || "$mcp_oauth_count" == "2" ]] || fail "runtime env must set AERA_MCP_OAUTH_ISSUER and AERA_MCP_OAUTH_CONSENT_URL together"
  for key in "${ai_spend_keys[@]}"; do count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"; count="$(grep -c "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" || true)"; ai_spend_count="$(( ai_spend_count + count ))"; done
  cloudru_count="$(grep -c '^CLOUDRU_API_KEY=' "$RUNTIME_ENV_FILE" || true)"
  model_count="$(( $(grep -c '^AERA_LLM_FAST_MODEL=' "$RUNTIME_ENV_FILE" || true) + $(grep -c '^AERA_LLM_QUALITY_MODEL=' "$RUNTIME_ENV_FILE" || true) ))"
  if [[ "$model_count" -gt 0 && "$cloudru_count" != "1" ]]; then fail "runtime model overrides require CLOUDRU_API_KEY"; fi

  RUNTIME_SHARED_ENV_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime-shared.XXXXXX.env")"; chmod 600 "$RUNTIME_SHARED_ENV_FILE"
  for key in "${shared_keys[@]}" "${oauth_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_SHARED_ENV_FILE"; done
  if [[ "$sandbox_count" == 2 ]]; then
    for key in "${sandbox_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_SHARED_ENV_FILE"; done
  fi
  local flags_on=()
  for key in "${flag_keys[@]}"; do
    count="$(grep -c "^${key}=" "$RUNTIME_ENV_FILE" || true)"; [[ "$count" -le 1 ]] || fail "runtime env may contain at most one $key"
    [[ "$count" == "0" ]] && continue
    grep -qE "^${key}=(true|false)$" "$RUNTIME_ENV_FILE" || fail "$key must be true or false"
    grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_SHARED_ENV_FILE"
    grep -q "^${key}=true$" "$RUNTIME_ENV_FILE" && flags_on+=("$key")
  done
  printf 'deploy: feature flags on: %s\n' "${flags_on[*]:-none}"
  # Quick-access enforcement belongs to API only, never to the worker. Validate the
  # private owner-controlled runtime setting before creating a Docker compose override.
  quick_access_count="$(grep -c '^AERA_QUICK_ACCESS_ENFORCED=' "$RUNTIME_ENV_FILE" || true)"
  [[ "$quick_access_count" -le 1 ]] || fail "runtime env may contain at most one AERA_QUICK_ACCESS_ENFORCED"
  if [[ "$quick_access_count" == "1" ]]; then
    grep -qE '^AERA_QUICK_ACCESS_ENFORCED=(true|false)
  voice_count="$(grep -c '^AERA_ASK_VOICE_STT_WORKSPACE_IDS=' "$RUNTIME_ENV_FILE" || true)"
  [[ "$voice_count" -le 1 ]] || fail "duplicate voice STT workspace allowlist"
  voice_workspaces="$(grep '^AERA_ASK_VOICE_STT_WORKSPACE_IDS=' "$RUNTIME_ENV_FILE" || true)"
  if [[ -n "$voice_workspaces" ]]; then
    [[ "$voice_workspaces" =~ ^AERA_ASK_VOICE_STT_WORKSPACE_IDS=ws_[a-zA-Z0-9_-]+(,ws_[a-zA-Z0-9_-]+)*$ ]] || fail "invalid voice STT workspace allowlist"
  fi
  if grep -q '^AERA_ASK_VOICE_STT_ENABLED=true$' "$RUNTIME_ENV_FILE"; then
    [[ -n "$voice_workspaces" ]] || fail "voice STT requires a workspace allowlist"
    [[ "$cloudru_count" == "1" ]] || fail "voice STT requires Cloud.ru API key"
  fi
  if [[ "$cloudru_count" == "1" || "$payment_count" -gt 0 || "$woocommerce_count" == "2" || "$wazzup_label_count" == "4" || "$mcp_oauth_count" == "2" || "$max_count" == "4" || "$ai_spend_count" -gt 0 || "$vendor_count" == 3 || "$quick_access_count" == "1" ]]; then
    RUNTIME_API_ENV_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime-api.XXXXXX.env")"; chmod 600 "$RUNTIME_API_ENV_FILE"
    if [[ "$cloudru_count" == "1" ]]; then for key in "${api_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done; fi
    if [[ -n "$voice_workspaces" ]]; then printf '%s\n' "$voice_workspaces" >> "$RUNTIME_API_ENV_FILE"; fi
    if [[ "$max_count" == "4" ]]; then for key in "${max_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    for key in "${payment_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done
    if [[ "$woocommerce_count" == "2" ]]; then for key in "${woocommerce_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Vendor signed ingress secrets are API-only.
    if [[ "$vendor_count" == 3 ]]; then for key in "${moysklad_vendor_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Partner Basic secret belongs to API token exchange only. NEVER forward it to worker.
    if [[ "$wazzup_label_count" == "4" ]]; then for key in "${wazzup_label_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Sign-in through AERA for MCP clients (ADR-021): API only.
    if [[ "$mcp_oauth_count" == "2" ]]; then for key in "${mcp_oauth_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # AI unit prices and operator ids: only set values reach the API, the worker never needs them.
    for key in "${ai_spend_keys[@]}"; do grep "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done
    # Banking PIN lock: explicit deployment-time switch, only visible to the API.
    if [[ "$quick_access_count" == "1" ]]; then
      grep '^AERA_QUICK_ACCESS_ENFORCED=' "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"
    fi
  fi

  RUNTIME_COMPOSE_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime.XXXXXX.yml")"; chmod 600 "$RUNTIME_COMPOSE_FILE"
  { printf 'services:\n'; printf '  api:\n'; printf '    env_file:\n'; printf '      - %s\n' "$RUNTIME_SHARED_ENV_FILE"; [[ -z "$RUNTIME_API_ENV_FILE" ]] || printf '      - %s\n' "$RUNTIME_API_ENV_FILE"; printf '  worker:\n'; printf '    env_file:\n'; printf '      - %s\n' "$RUNTIME_SHARED_ENV_FILE"; } > "$RUNTIME_COMPOSE_FILE"
  printf 'deploy: Wazzup Label partner credentials staged for API only: %s\n' "$([[ "$wazzup_label_count" == "4" ]] && printf yes || printf no)"
  printf 'deploy: MCP sign-in through AERA: %s\n' "$([[ "$mcp_oauth_count" == "2" ]] && printf enabled || printf disabled)"
  printf 'deploy: AI spend settings: %s\n' "$([[ "$ai_spend_count" -gt 0 ]] && printf "$ai_spend_count" || printf none)"
  printf 'deploy: Website quick-access server guard: %s\n' "$([[ "$quick_access_count" == "1" ]] && grep -q '^AERA_QUICK_ACCESS_ENFORCED=true
  printf 'deploy: MoySklad Vendor API-only credentials: %s\n' "$([[ "$vendor_count" == 3 ]] && printf configured || printf disabled)"
  printf 'deploy: runtime env enabled from %s (Cloud.ru API secret: %s, MAX: %s, payment keys: %s, OAuth clients: GOOGLE_ANALYTICS%s, WooCommerce keys: %s)\n' "$RUNTIME_ENV_FILE" "$([[ "$cloudru_count" == "1" ]] && printf enabled || printf disabled)" "$([[ "$max_count" == "4" ]] && printf enabled || printf disabled)" "$([[ "$payment_count" -gt 0 ]] && printf "$payment_count" || printf none)" "${oauth_names[*]:+ ${oauth_names[*]}}" "$([[ "$woocommerce_count" == "2" ]] && printf enabled || printf disabled)"
}
prepare_runtime_env

docker() { command docker --host unix:///var/run/docker.sock "$@"; }
compose() { local args=(--project-name aera-production --env-file /dev/null -f "$COMPOSE_FILE"); [[ -z "$RUNTIME_COMPOSE_FILE" ]] || args+=(-f "$RUNTIME_COMPOSE_FILE"); docker compose "${args[@]}" "$@"; }
compose version >/dev/null
[[ -f "$COMPOSE_FILE" ]] || fail "compose file not found: $COMPOSE_FILE"
rollback_tag=""
old_image_id="$(docker image inspect aera-app:prod --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$old_image_id" ]]; then rollback_tag="aera-app:rollback-$(date -u +%Y%m%dT%H%M%SZ)"; docker tag "$old_image_id" "$rollback_tag"; printf 'deploy: preserved previous image as %s\n' "$rollback_tag"; fi
printf 'deploy: building %s at %s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
compose build --pull migrate
printf 'deploy: starting production stack\n'
compose up -d --remove-orphans
service_health() { local service="$1" container_id; container_id="$(compose ps -q "$service" 2>/dev/null || true)"; [[ -n "$container_id" ]] || return 0; docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true; }
attempts=$(( (WAIT_SECONDS + 1) / 2 )); last_health=""; api_health=""; worker_health=""
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  api_health="$(service_health api)"; worker_health="$(service_health worker)"; last_health="$(curl --fail --silent --show-error --max-time 5 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)"
  if [[ "$api_health" == "healthy" && "$worker_health" == "healthy" && "$last_health" == *'"status":"ok"'* && "$last_health" == *"\"commitSha\":\"$sha\""* ]]; then printf 'deploy: api=healthy worker=healthy commitSha=%s\n' "$sha"; compose ps; exit 0; fi
  sleep 2
done
printf 'deploy: health did not converge to %s within %ss (api=%s worker=%s)\n' "$sha" "$WAIT_SECONDS" "${api_health:-missing}" "${worker_health:-missing}" >&2
if [[ -n "$last_health" ]]; then printf 'deploy: last health payload: %s\n' "$last_health" >&2; fi
compose ps >&2 || true
if [[ -n "$rollback_tag" ]]; then printf 'deploy: previous image is preserved as %s\n' "$rollback_tag" >&2; printf 'deploy: do not roll application code back automatically after migrations; assess schema compatibility first\n' >&2; fi
exit 1
 "$RUNTIME_ENV_FILE" ||
      fail "AERA_QUICK_ACCESS_ENFORCED must be true or false"
  fi
  local voice_workspaces voice_count
  voice_count="$(grep -c '^AERA_ASK_VOICE_STT_WORKSPACE_IDS=' "$RUNTIME_ENV_FILE" || true)"
  [[ "$voice_count" -le 1 ]] || fail "duplicate voice STT workspace allowlist"
  voice_workspaces="$(grep '^AERA_ASK_VOICE_STT_WORKSPACE_IDS=' "$RUNTIME_ENV_FILE" || true)"
  if [[ -n "$voice_workspaces" ]]; then
    [[ "$voice_workspaces" =~ ^AERA_ASK_VOICE_STT_WORKSPACE_IDS=ws_[a-zA-Z0-9_-]+(,ws_[a-zA-Z0-9_-]+)*$ ]] || fail "invalid voice STT workspace allowlist"
  fi
  if grep -q '^AERA_ASK_VOICE_STT_ENABLED=true$' "$RUNTIME_ENV_FILE"; then
    [[ -n "$voice_workspaces" ]] || fail "voice STT requires a workspace allowlist"
    [[ "$cloudru_count" == "1" ]] || fail "voice STT requires Cloud.ru API key"
  fi
  if [[ "$cloudru_count" == "1" || "$payment_count" -gt 0 || "$woocommerce_count" == "2" || "$wazzup_label_count" == "4" || "$mcp_oauth_count" == "2" || "$max_count" == "4" || "$ai_spend_count" -gt 0 || "$vendor_count" == 3 ]]; then
    RUNTIME_API_ENV_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime-api.XXXXXX.env")"; chmod 600 "$RUNTIME_API_ENV_FILE"
    if [[ "$cloudru_count" == "1" ]]; then for key in "${api_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done; fi
    if [[ -n "$voice_workspaces" ]]; then printf '%s\n' "$voice_workspaces" >> "$RUNTIME_API_ENV_FILE"; fi
    if [[ "$max_count" == "4" ]]; then for key in "${max_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    for key in "${payment_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done
    if [[ "$woocommerce_count" == "2" ]]; then for key in "${woocommerce_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Vendor signed ingress secrets are API-only.
    if [[ "$vendor_count" == 3 ]]; then for key in "${moysklad_vendor_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Partner Basic secret belongs to API token exchange only. NEVER forward it to worker.
    if [[ "$wazzup_label_count" == "4" ]]; then for key in "${wazzup_label_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Sign-in through AERA for MCP clients (ADR-021): API only.
    if [[ "$mcp_oauth_count" == "2" ]]; then for key in "${mcp_oauth_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # AI unit prices and operator ids: only set values reach the API, the worker never needs them.
    for key in "${ai_spend_keys[@]}"; do grep "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done
  fi

  RUNTIME_COMPOSE_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime.XXXXXX.yml")"; chmod 600 "$RUNTIME_COMPOSE_FILE"
  { printf 'services:\n'; printf '  api:\n'; printf '    env_file:\n'; printf '      - %s\n' "$RUNTIME_SHARED_ENV_FILE"; [[ -z "$RUNTIME_API_ENV_FILE" ]] || printf '      - %s\n' "$RUNTIME_API_ENV_FILE"; printf '  worker:\n'; printf '    env_file:\n'; printf '      - %s\n' "$RUNTIME_SHARED_ENV_FILE"; } > "$RUNTIME_COMPOSE_FILE"
  printf 'deploy: Wazzup Label partner credentials staged for API only: %s\n' "$([[ "$wazzup_label_count" == "4" ]] && printf yes || printf no)"
  printf 'deploy: MCP sign-in through AERA: %s\n' "$([[ "$mcp_oauth_count" == "2" ]] && printf enabled || printf disabled)"
  printf 'deploy: AI spend settings: %s\n' "$([[ "$ai_spend_count" -gt 0 ]] && printf "$ai_spend_count" || printf none)"
  printf 'deploy: MoySklad Vendor API-only credentials: %s\n' "$([[ "$vendor_count" == 3 ]] && printf configured || printf disabled)"
  printf 'deploy: runtime env enabled from %s (Cloud.ru API secret: %s, MAX: %s, payment keys: %s, OAuth clients: GOOGLE_ANALYTICS%s, WooCommerce keys: %s)\n' "$RUNTIME_ENV_FILE" "$([[ "$cloudru_count" == "1" ]] && printf enabled || printf disabled)" "$([[ "$max_count" == "4" ]] && printf enabled || printf disabled)" "$([[ "$payment_count" -gt 0 ]] && printf "$payment_count" || printf none)" "${oauth_names[*]:+ ${oauth_names[*]}}" "$([[ "$woocommerce_count" == "2" ]] && printf enabled || printf disabled)"
}
prepare_runtime_env

docker() { command docker --host unix:///var/run/docker.sock "$@"; }
compose() { local args=(--project-name aera-production --env-file /dev/null -f "$COMPOSE_FILE"); [[ -z "$RUNTIME_COMPOSE_FILE" ]] || args+=(-f "$RUNTIME_COMPOSE_FILE"); docker compose "${args[@]}" "$@"; }
compose version >/dev/null
[[ -f "$COMPOSE_FILE" ]] || fail "compose file not found: $COMPOSE_FILE"
rollback_tag=""
old_image_id="$(docker image inspect aera-app:prod --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$old_image_id" ]]; then rollback_tag="aera-app:rollback-$(date -u +%Y%m%dT%H%M%SZ)"; docker tag "$old_image_id" "$rollback_tag"; printf 'deploy: preserved previous image as %s\n' "$rollback_tag"; fi
printf 'deploy: building %s at %s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
compose build --pull migrate
printf 'deploy: starting production stack\n'
compose up -d --remove-orphans
service_health() { local service="$1" container_id; container_id="$(compose ps -q "$service" 2>/dev/null || true)"; [[ -n "$container_id" ]] || return 0; docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true; }
attempts=$(( (WAIT_SECONDS + 1) / 2 )); last_health=""; api_health=""; worker_health=""
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  api_health="$(service_health api)"; worker_health="$(service_health worker)"; last_health="$(curl --fail --silent --show-error --max-time 5 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)"
  if [[ "$api_health" == "healthy" && "$worker_health" == "healthy" && "$last_health" == *'"status":"ok"'* && "$last_health" == *"\"commitSha\":\"$sha\""* ]]; then printf 'deploy: api=healthy worker=healthy commitSha=%s\n' "$sha"; compose ps; exit 0; fi
  sleep 2
done
printf 'deploy: health did not converge to %s within %ss (api=%s worker=%s)\n' "$sha" "$WAIT_SECONDS" "${api_health:-missing}" "${worker_health:-missing}" >&2
if [[ -n "$last_health" ]]; then printf 'deploy: last health payload: %s\n' "$last_health" >&2; fi
compose ps >&2 || true
if [[ -n "$rollback_tag" ]]; then printf 'deploy: previous image is preserved as %s\n' "$rollback_tag" >&2; printf 'deploy: do not roll application code back automatically after migrations; assess schema compatibility first\n' >&2; fi
exit 1
 "$RUNTIME_ENV_FILE" && printf enabled || printf disabled)"
  printf 'deploy: MoySklad Vendor API-only credentials: %s\n' "$([[ "$vendor_count" == 3 ]] && printf configured || printf disabled)"
  printf 'deploy: runtime env enabled from %s (Cloud.ru API secret: %s, MAX: %s, payment keys: %s, OAuth clients: GOOGLE_ANALYTICS%s, WooCommerce keys: %s)\n' "$RUNTIME_ENV_FILE" "$([[ "$cloudru_count" == "1" ]] && printf enabled || printf disabled)" "$([[ "$max_count" == "4" ]] && printf enabled || printf disabled)" "$([[ "$payment_count" -gt 0 ]] && printf "$payment_count" || printf none)" "${oauth_names[*]:+ ${oauth_names[*]}}" "$([[ "$woocommerce_count" == "2" ]] && printf enabled || printf disabled)"
}
prepare_runtime_env

docker() { command docker --host unix:///var/run/docker.sock "$@"; }
compose() { local args=(--project-name aera-production --env-file /dev/null -f "$COMPOSE_FILE"); [[ -z "$RUNTIME_COMPOSE_FILE" ]] || args+=(-f "$RUNTIME_COMPOSE_FILE"); docker compose "${args[@]}" "$@"; }
compose version >/dev/null
[[ -f "$COMPOSE_FILE" ]] || fail "compose file not found: $COMPOSE_FILE"
rollback_tag=""
old_image_id="$(docker image inspect aera-app:prod --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$old_image_id" ]]; then rollback_tag="aera-app:rollback-$(date -u +%Y%m%dT%H%M%SZ)"; docker tag "$old_image_id" "$rollback_tag"; printf 'deploy: preserved previous image as %s\n' "$rollback_tag"; fi
printf 'deploy: building %s at %s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
compose build --pull migrate
printf 'deploy: starting production stack\n'
compose up -d --remove-orphans
service_health() { local service="$1" container_id; container_id="$(compose ps -q "$service" 2>/dev/null || true)"; [[ -n "$container_id" ]] || return 0; docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true; }
attempts=$(( (WAIT_SECONDS + 1) / 2 )); last_health=""; api_health=""; worker_health=""
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  api_health="$(service_health api)"; worker_health="$(service_health worker)"; last_health="$(curl --fail --silent --show-error --max-time 5 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)"
  if [[ "$api_health" == "healthy" && "$worker_health" == "healthy" && "$last_health" == *'"status":"ok"'* && "$last_health" == *"\"commitSha\":\"$sha\""* ]]; then printf 'deploy: api=healthy worker=healthy commitSha=%s\n' "$sha"; compose ps; exit 0; fi
  sleep 2
done
printf 'deploy: health did not converge to %s within %ss (api=%s worker=%s)\n' "$sha" "$WAIT_SECONDS" "${api_health:-missing}" "${worker_health:-missing}" >&2
if [[ -n "$last_health" ]]; then printf 'deploy: last health payload: %s\n' "$last_health" >&2; fi
compose ps >&2 || true
if [[ -n "$rollback_tag" ]]; then printf 'deploy: previous image is preserved as %s\n' "$rollback_tag" >&2; printf 'deploy: do not roll application code back automatically after migrations; assess schema compatibility first\n' >&2; fi
exit 1
 "$RUNTIME_ENV_FILE" ||
      fail "AERA_QUICK_ACCESS_ENFORCED must be true or false"
  fi
  local voice_workspaces voice_count
  voice_count="$(grep -c '^AERA_ASK_VOICE_STT_WORKSPACE_IDS=' "$RUNTIME_ENV_FILE" || true)"
  [[ "$voice_count" -le 1 ]] || fail "duplicate voice STT workspace allowlist"
  voice_workspaces="$(grep '^AERA_ASK_VOICE_STT_WORKSPACE_IDS=' "$RUNTIME_ENV_FILE" || true)"
  if [[ -n "$voice_workspaces" ]]; then
    [[ "$voice_workspaces" =~ ^AERA_ASK_VOICE_STT_WORKSPACE_IDS=ws_[a-zA-Z0-9_-]+(,ws_[a-zA-Z0-9_-]+)*$ ]] || fail "invalid voice STT workspace allowlist"
  fi
  if grep -q '^AERA_ASK_VOICE_STT_ENABLED=true$' "$RUNTIME_ENV_FILE"; then
    [[ -n "$voice_workspaces" ]] || fail "voice STT requires a workspace allowlist"
    [[ "$cloudru_count" == "1" ]] || fail "voice STT requires Cloud.ru API key"
  fi
  if [[ "$cloudru_count" == "1" || "$payment_count" -gt 0 || "$woocommerce_count" == "2" || "$wazzup_label_count" == "4" || "$mcp_oauth_count" == "2" || "$max_count" == "4" || "$ai_spend_count" -gt 0 || "$vendor_count" == 3 ]]; then
    RUNTIME_API_ENV_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime-api.XXXXXX.env")"; chmod 600 "$RUNTIME_API_ENV_FILE"
    if [[ "$cloudru_count" == "1" ]]; then for key in "${api_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done; fi
    if [[ -n "$voice_workspaces" ]]; then printf '%s\n' "$voice_workspaces" >> "$RUNTIME_API_ENV_FILE"; fi
    if [[ "$max_count" == "4" ]]; then for key in "${max_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    for key in "${payment_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done
    if [[ "$woocommerce_count" == "2" ]]; then for key in "${woocommerce_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Vendor signed ingress secrets are API-only.
    if [[ "$vendor_count" == 3 ]]; then for key in "${moysklad_vendor_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Partner Basic secret belongs to API token exchange only. NEVER forward it to worker.
    if [[ "$wazzup_label_count" == "4" ]]; then for key in "${wazzup_label_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # Sign-in through AERA for MCP clients (ADR-021): API only.
    if [[ "$mcp_oauth_count" == "2" ]]; then for key in "${mcp_oauth_keys[@]}"; do grep "^${key}=" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE"; done; fi
    # AI unit prices and operator ids: only set values reach the API, the worker never needs them.
    for key in "${ai_spend_keys[@]}"; do grep "^${key}=.*[^[:space:]]" "$RUNTIME_ENV_FILE" >> "$RUNTIME_API_ENV_FILE" || true; done
  fi

  RUNTIME_COMPOSE_FILE="$(mktemp "$RUNTIME_TEMP_DIR/aera-runtime.XXXXXX.yml")"; chmod 600 "$RUNTIME_COMPOSE_FILE"
  { printf 'services:\n'; printf '  api:\n'; printf '    env_file:\n'; printf '      - %s\n' "$RUNTIME_SHARED_ENV_FILE"; [[ -z "$RUNTIME_API_ENV_FILE" ]] || printf '      - %s\n' "$RUNTIME_API_ENV_FILE"; printf '  worker:\n'; printf '    env_file:\n'; printf '      - %s\n' "$RUNTIME_SHARED_ENV_FILE"; } > "$RUNTIME_COMPOSE_FILE"
  printf 'deploy: Wazzup Label partner credentials staged for API only: %s\n' "$([[ "$wazzup_label_count" == "4" ]] && printf yes || printf no)"
  printf 'deploy: MCP sign-in through AERA: %s\n' "$([[ "$mcp_oauth_count" == "2" ]] && printf enabled || printf disabled)"
  printf 'deploy: AI spend settings: %s\n' "$([[ "$ai_spend_count" -gt 0 ]] && printf "$ai_spend_count" || printf none)"
  printf 'deploy: MoySklad Vendor API-only credentials: %s\n' "$([[ "$vendor_count" == 3 ]] && printf configured || printf disabled)"
  printf 'deploy: runtime env enabled from %s (Cloud.ru API secret: %s, MAX: %s, payment keys: %s, OAuth clients: GOOGLE_ANALYTICS%s, WooCommerce keys: %s)\n' "$RUNTIME_ENV_FILE" "$([[ "$cloudru_count" == "1" ]] && printf enabled || printf disabled)" "$([[ "$max_count" == "4" ]] && printf enabled || printf disabled)" "$([[ "$payment_count" -gt 0 ]] && printf "$payment_count" || printf none)" "${oauth_names[*]:+ ${oauth_names[*]}}" "$([[ "$woocommerce_count" == "2" ]] && printf enabled || printf disabled)"
}
prepare_runtime_env

docker() { command docker --host unix:///var/run/docker.sock "$@"; }
compose() { local args=(--project-name aera-production --env-file /dev/null -f "$COMPOSE_FILE"); [[ -z "$RUNTIME_COMPOSE_FILE" ]] || args+=(-f "$RUNTIME_COMPOSE_FILE"); docker compose "${args[@]}" "$@"; }
compose version >/dev/null
[[ -f "$COMPOSE_FILE" ]] || fail "compose file not found: $COMPOSE_FILE"
rollback_tag=""
old_image_id="$(docker image inspect aera-app:prod --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$old_image_id" ]]; then rollback_tag="aera-app:rollback-$(date -u +%Y%m%dT%H%M%SZ)"; docker tag "$old_image_id" "$rollback_tag"; printf 'deploy: preserved previous image as %s\n' "$rollback_tag"; fi
printf 'deploy: building %s at %s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
compose build --pull migrate
printf 'deploy: starting production stack\n'
compose up -d --remove-orphans
service_health() { local service="$1" container_id; container_id="$(compose ps -q "$service" 2>/dev/null || true)"; [[ -n "$container_id" ]] || return 0; docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true; }
attempts=$(( (WAIT_SECONDS + 1) / 2 )); last_health=""; api_health=""; worker_health=""
for ((attempt = 1; attempt <= attempts; attempt += 1)); do
  api_health="$(service_health api)"; worker_health="$(service_health worker)"; last_health="$(curl --fail --silent --show-error --max-time 5 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)"
  if [[ "$api_health" == "healthy" && "$worker_health" == "healthy" && "$last_health" == *'"status":"ok"'* && "$last_health" == *"\"commitSha\":\"$sha\""* ]]; then printf 'deploy: api=healthy worker=healthy commitSha=%s\n' "$sha"; compose ps; exit 0; fi
  sleep 2
done
printf 'deploy: health did not converge to %s within %ss (api=%s worker=%s)\n' "$sha" "$WAIT_SECONDS" "${api_health:-missing}" "${worker_health:-missing}" >&2
if [[ -n "$last_health" ]]; then printf 'deploy: last health payload: %s\n' "$last_health" >&2; fi
compose ps >&2 || true
if [[ -n "$rollback_tag" ]]; then printf 'deploy: previous image is preserved as %s\n' "$rollback_tag" >&2; printf 'deploy: do not roll application code back automatically after migrations; assess schema compatibility first\n' >&2; fi
exit 1
