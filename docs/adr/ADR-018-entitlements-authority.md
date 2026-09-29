# ADR-018: Effective entitlements are the only product-access authority

- Status: Accepted
- Date: 2026-09-29
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1, Phase 6

## Context

AERA already had legacy limits embedded in Workspace and now has Trial and Billing as separate lifecycle modules. Leaving feature checks on Workspace or plan names would create several competing access authorities.

The Blueprint requires Plan != Entitlements, backend security checks, frontend display guards, and server-owned FULL / READ_ONLY / BLOCKED access modes.

## Decision

### 1. EntitlementGrant is the durable source record

Each grant belongs to a workspace and has a typed key, typed value, source_type, source_id, starts_at and optional ends_at.

Supported sources are PLAN, ADDON, TRIAL, PROMOTION, MANUAL and ENTERPRISE_AGREEMENT.

Grant values are absolute candidates for an effective key, not arithmetic deltas. Commercial translators must therefore emit the resulting effective value for a key.

A source identity is unique per workspace + key + source_type + source_id. Replayed payment/webhook/recalculation work updates the same logical grant instead of appending duplicate authority.

### 2. One centralized resolver decides effective values

The resolver evaluates active grants on half-open time intervals and chooses one deterministic winner per key.

Source precedence is MANUAL > ENTERPRISE_AGREEMENT > PROMOTION > ADDON > PLAN > TRIAL. Within one source type, the latest start wins, then id is the deterministic tie-breaker.

No application code may authorize a feature with plan-name checks.

### 3. Legacy Workspace entitlements are migration fallback only

Existing Workspace entitlement columns remain readable while old workspaces migrate. They are no longer the API access authority.

If no active grant exists for a key, the resolver uses the legacy Workspace value. New commercial behavior must be introduced through EntitlementGrant rather than mutating plan checks across the product.

### 4. AccessMode is server-owned

FULL: active trial, ACTIVE subscription, PAST_DUE or GRACE_PERIOD, or an explicitly commercially-exempt demo workspace.

READ_ONLY: canceled/expired commercial access or expired trial.

BLOCKED: inactive workspace or no commercial access after onboarding.

The frontend consumes this value. It never derives access mode from dates.

### 5. Backend guards consume resolved entitlements

Analytics reads require analytics.dashboard and a non-BLOCKED access mode.

History windows use history.days.

CRM source creation uses crm.integrations.max. The resolved limit is passed through IntegrationRuntime into the atomic repository transaction so concurrency cannot bypass it.

Manual sync requires FULL access.

### 6. Frontend guards are UX only

Desktop hydrates the same entitlement snapshot from bootstrap and refreshes it through GET /me/entitlements.

READ_ONLY keeps analytics visible and disables new commercial mutations. BLOCKED replaces product content with an access-state screen while settings remain reachable.

Backend enforcement remains authoritative even if the client is modified.

### 7. Plan matrix remains an explicit product decision

Phase 6 intentionally does not invent START / BUSINESS / PRO feature matrices that are not defined by the Blueprint. It provides PLAN grant support and the resolver contract; a later commercial translator must emit explicit PLAN grants from an approved matrix.

### 8. No cached authority in Phase 6

Effective entitlements are resolved from grants and current lifecycle state on demand. ENTITLEMENTS_CHANGED invalidation can be added when caching/event delivery is introduced; correctness does not currently depend on an event bus.

## Consequences

- Plan names are commercial metadata, not authorization checks.
- Billing and Trial may change independently without duplicating access logic.
- Higher CRM limits can exceed the old Workspace hard cap without losing atomic slot protection.
- Expired users keep read-only analytics according to the Blueprint journey.
- Manual/support grants can override commercial defaults without editing subscription records.
