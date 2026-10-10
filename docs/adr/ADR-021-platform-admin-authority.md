# ADR-021: Platform admin authority is independent from workspace roles

- Status: Accepted
- Date: 2026-09-30
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1 §§49–51 / Phase 10

## Context

AERA already has workspace-scoped roles `owner`, `admin` and `member`. Those roles authorize actions only inside one customer workspace.

Phase 10 introduces an internal AERA Admin surface that can inspect multiple customer organizations and perform support/operational actions. Reusing a workspace role for this purpose would violate tenant isolation: a customer workspace OWNER or ADMIN must never become an AERA platform administrator.

## Decision

### 1. Platform authority is an Identity property

Identity stores a separate `platformRole`:

- `USER`
- `ADMIN`
- `SUPPORT`

Missing legacy values are interpreted as `USER`.

### 2. Registration can never self-elevate

Public registration always creates `platformRole = USER`.

No public account/profile/workspace endpoint accepts or mutates `platformRole`.

Provisioning or revoking internal platform roles is an operational control-plane action outside the customer product API until a separately secured operator-provisioning mechanism is designed.

### 3. Workspace roles never imply platform roles

`workspace.owner`, `workspace.admin` and `workspace.member` remain tenant-scoped authorization only.

Admin routes must resolve the authenticated Identity user and validate `platformRole` independently of workspace memberships.

### 4. Read and mutation authority are separated

- `ADMIN`: may use internal read surfaces and explicitly supported admin mutations.
- `SUPPORT`: may use approved read-only support surfaces.
- `USER`: no `/admin/*` access.

Dangerous mutations require `ADMIN` even when `SUPPORT` may inspect the same resource.

### 5. Admin views never expose secrets

Internal read models may expose identifiers, statuses, timestamps and sanitized error codes, but never:

- password hashes;
- session/access/refresh token hashes;
- CRM credentials or encrypted credential payloads;
- payment-provider raw payloads or webhook signatures;
- raw provider records containing customer secrets.

### 6. Every admin mutation is audited

Every Phase 10 mutation writes an append-only workspace or platform audit event with the real operator user id and sanitized metadata.

### 7. Temporary entitlement actions are grant-only

Phase 10 Admin may add temporary MANUAL entitlement authority, but it may not use that surface to reduce a customer's current effective access. Boolean grants only enable capabilities; numeric grants must be at least the current effective limit.

The grant-only invariant is enforced again at persistence time. MANUAL writes for the same workspace and entitlement key are serialized, overlapping lower values are rejected, and a competing source cannot publish backdated or equal-time authority after another source has committed. This keeps concurrent support actions monotonic without changing the general entitlement resolver precedence defined by ADR-018.

Revocation/reduction requires a separately explicit lifecycle operation.

### 8. Support Mode impersonation is not implemented by pretending

Blueprint §51 marks impersonation as future work.

Until a dedicated short-lived support-session model exists with mandatory reason, TTL, visible banner and audit trail, Support users do not impersonate customer sessions. They use explicit read-only Admin APIs.

## Consequences

- Customer workspace authority cannot cross tenant boundaries.
- Legacy accounts fail closed.
- Admin APIs can be added without weakening normal workspace authorization.
- Support workflows remain observable without sharing customer credentials or sessions.
