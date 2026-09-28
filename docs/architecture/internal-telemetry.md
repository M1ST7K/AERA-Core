# Internal telemetry and tracing

AERA observes its own API and integration worker through the lightweight `@aera/telemetry`
package. The package is intentionally dependency-free and in-process: it does not introduce a
new metrics database, queue, tracing backend, Redis, Prometheus server, or tenant-facing API.

## Security boundary

Telemetry is aggregate operational data only.

It MUST NOT contain:

- workspace, user, account, connection, provider-record or customer identifiers as labels;
- raw request paths containing workspace/connection ids;
- provider payloads;
- OAuth tokens, API keys, webhook secrets or credential ciphertext;
- raw Ask AERA questions or AI prompts.

The registry accepts only the bounded label keys:
`component`, `method`, `status_family`, `operation`, `result`, `provider`, and
`health`. Unsafe label keys or values are rejected.

HTTP traces store only a generated trace/span id plus method, status and a bounded operation
classification. Worker sync traces do not store tenant or connection ids. The recent span buffer is
bounded in memory and is not a durable trace store.

## Export

Set `AERA_TELEMETRY_TOKEN` to a 32-256 character non-whitespace server secret to enable export.
If the token is absent, telemetry export routes are disabled.

API:

- `GET /v1/internal/telemetry/metrics`
- `GET /v1/internal/telemetry/traces`

Worker (bound to `127.0.0.1`):

- `GET /metrics`
- `GET /traces`

All four export routes require `Authorization: Bearer <AERA_TELEMETRY_TOKEN>` and return
`Cache-Control: no-store`.

The metrics endpoint uses Prometheus text exposition. Observation metrics expose count, sum and max;
AERA does not pretend these are histogram quantiles.

## Metrics

API:

- `aera_http_requests_total`
- `aera_http_request_duration_ms`
- `aera_analytics_query_duration_ms`
- `aera_ai_requests_total`
- `aera_ai_request_duration_ms`
- `aera_ai_failures_total`
- `aera_provider_errors_total` for OAuth/provider failures handled by the API
- `aera_provider_rate_limits_total`

Worker/integration platform:

- `aera_sync_jobs_total` — sync attempts by provider, kind and resulting state
- `aera_sync_job_duration_ms`
- `aera_provider_errors_total`
- `aera_provider_rate_limits_total`
- `aera_token_refresh_total`
- `aera_token_refresh_duration_ms`
- `aera_token_refresh_failures_total`
- `aera_sync_jobs_pending` — gauge by provider and queued/running/rate-limited state
- `aera_connector_health` — number of connections by provider and health state
- `aera_data_freshness_seconds` — worst active-connection freshness per provider

These series are deliberately provider-aggregate across tenants. Operational alerting may use them
without learning which workspace produced a sample.

## Collection behavior

Sync completion metrics are event-driven from the durable sync lifecycle. Credential refresh
telemetry is emitted at the centralized runtime refresh boundary. Queue, connector-health and
freshness gauges are recomputed every 30 seconds by the worker and replace their previous samples.

This telemetry complements persisted AERA business alerts and connection health. It is for operating
AERA itself; it is not part of customer analytics and must never be used as a shortcut around the
canonical metric registry.
