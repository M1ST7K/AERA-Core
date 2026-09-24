# ADR-010: PostgreSQL with workspace-scoped repositories

- Status: Accepted
- Date: 2026-09-24

## Context

AERA is multi-tenant from day one.

## Decision

- PostgreSQL, accessed with Drizzle ORM (`@aera/db`). Every tenant table carries `workspace_id`.
- Access goes only through `TenantStore.forWorkspace(id)`, which returns a repository bound to that workspace. No repository method accepts a workspace id, and writes whose payload names another workspace are rejected.
- Membership is resolved server-side from the session; a workspace id in the URL grants nothing (the API returns 404).
- Idempotency is enforced by unique constraints: `(workspace_id, deduplication_key)` on raw envelopes and `(connection_id, provider_entity_type, provider_entity_id)` on canonical records.
- Triggers make `audit_log` and `mapping_profiles` append-only; a tenant purge requires `SET LOCAL aera.tenant_purge = 'on'`.
- Tests run on PGlite (in-process Postgres) with the real migrations. `store-parity.test.ts` proves the Postgres store produces exactly the same analysis as the in-memory store.

## Consequences

- Row-level security is a planned hardening step on top of repository scoping.
- Raw provider payload bodies belong in encrypted object storage, referenced by hash.
