# ADR-015: Product lifecycle blueprint and modular-monolith ownership

- Status: Accepted
- Date: 2026-09-29

## Context

AERA уже имеет production-oriented connector, analytics, tenancy and desktop-session foundations, but the
end-to-end SaaS lifecycle (registration → verification → workspace → onboarding → trial → billing →
entitlements) was not represented by one canonical product contract.

Without a single lifecycle contract, website, API and desktop can accidentally invent independent state,
authorization or billing rules.

## Decision

[AERA PRODUCT LOGIC BLUEPRINT v1](../product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md) is the canonical product
logic source of truth.

The implementation remains a modular monolith. Existing package boundaries are evolved rather than replaced
with microservices.

The following separations are mandatory:

- User != Organization/Workspace.
- Payment != Access.
- Plan != Entitlements.
- Integration != paid IntegrationSlot.
- Feature flags != Entitlements.
- Frontend guards != backend authorization.

Identity has one backend authority shared by web and desktop. Desktop migrates to browser-based PKCE and never
receives the user's password.

Business data remains workspace scoped. Billing and entitlements become separate modules and neither is
embedded into analytics or connector implementations.

## Compatibility

The current API already uses the internal version prefix `/v1`. Existing desktop clients must remain
compatible during staged migration. Breaking behavior requires either a compatibility window or `/v2`.

Phase 1 extends the existing `@aera/auth` boundary rather than replacing rotating opaque sessions.

## Enforcement

A code change that contradicts the canonical blueprint requires a new ADR before merge.

In particular, no implementation may:

- activate subscriptions from a browser success redirect;
- trust frontend prices;
- store provider credentials in plaintext;
- bind tenant business rows directly to a user instead of workspace scope;
- duplicate auth logic for Desktop;
- perform connector synchronization inside an HTTP request;
- scatter plan-name checks instead of resolving entitlements;
- delete tenant data when a subscription is canceled.

## Consequences

The product lifecycle can grow by adding modules and domain events without coupling payment state, identity,
tenant ownership and product permissions together.
