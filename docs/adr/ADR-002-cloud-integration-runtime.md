# ADR-002: Integrations run in the cloud, never on the desktop

- Status: Accepted
- Date: 2026-09-24

## Context

Provider APIs need secrets, webhooks, retries and 24/7 scheduling. A desktop app is offline most of the time and cannot keep secrets.

## Decision

- All connector execution happens server-side: `@aera/integration-runtime` (the composition root), `apps/api` (webhooks, tracking intake, OAuth callbacks later) and `apps/worker` (scheduled sync, retries, dead-letter queue).
- Credentials are encrypted with AES-256-GCM (`CredentialVault`), using the workspace and connection ids as AAD; the key comes from KMS or the environment.
- Webhooks are verified with HMAC-SHA256 (`x-aera-signature: v1=…`, `x-aera-timestamp`, 300 s tolerance).

## Consequences

- The desktop works as a thin client and shows data freshness honestly (`dataFreshnessSeconds`, stale badges).
- The worker queue is in-memory in this phase; its interface is shaped so a Postgres-backed queue (`FOR UPDATE SKIP LOCKED`) can replace it.
