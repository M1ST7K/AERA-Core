# ADR-005: Connector SDK and contract testkit

- Status: Accepted
- Date: 2026-09-24

## Context

Connectors must be written in isolation and proven before they reach production data.

## Decision

- `@aera/connector-sdk` defines `ConnectorDefinition`: manifest, `authStrategy`, capabilities, `testConnection`, `startInitialSync`, `runIncrementalSync`, optional `runReconciliation`, `handleWebhook`, `registerWebhooks` and `unregisterWebhooks`, plus a pure `normalize`.
- Supporting pieces: raw and normalized envelopes, `ConnectorError` with the error taxonomy, `decideRetry` (full-jitter backoff), webhook signing, and secret redaction.
- `@aera/connector-testkit` provides `describeConnectorContract()` with auth, capabilities, sync, webhook, normalization, reconciliation and idempotency sections. Sections are gated by capability.
- Reference connectors: mock CRM, commerce and booking; the generic webhook; AERA tracking;
  Universal REST (`@aera/connector-rest`) for customer-described HTTPS APIs.

## Consequences

- `pnpm test:contracts` runs the suite for every connector.
- Normalization is pure and deterministic, so reprocessing after a mapping change is safe.
