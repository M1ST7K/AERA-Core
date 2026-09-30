# AERA Architecture Map

Status: **Canonical architecture orientation**
Updated: 2026-09-30

This document is a compact map of the current AERA modular monolith. It does not replace the Blueprint. It explains where authority lives so future implementation does not create parallel models.

## 1. System shape

```text
Website / Desktop
        │
        │ typed HTTP contracts
        ▼
┌───────────────────────────┐
│         apps/api          │
│ auth / account / workspace│
│ onboarding / billing      │
│ integrations / analytics  │
└─────────────┬─────────────┘
              │
     service / domain ports
              │
 ┌────────────┼────────────────────────────────────────┐
 ▼            ▼             ▼             ▼            ▼
@aera/auth  @aera/billing @aera/entitlements @aera/ingestion @aera/integration-runtime
 │            │             │             │            │
 └────────────┴─────────────┴─────────────┴────────────┘
                              │
                              ▼
                         @aera/db
                              │
                              ▼
                         PostgreSQL

apps/worker consumes durable sync work.
apps/desktop is a projection of backend state.
Connector packages sit behind integration-runtime/SDK boundaries.
```

## 2. Authority table

| Concern | Authority | Never use as authority |
|---|---|---|
| User identity | `@aera/auth` + User persistence | Workspace, Desktop local state |
| Authentication session | rotating server session | infinite JWT, tenant claim in token |
| Tenant access | active WorkspaceMembership + centralized permission matrix | direct role comparisons in endpoints |
| Workspace lifecycle | Workspace | User record |
| Onboarding | OnboardingProgress backend reducer | current Desktop screen |
| Trial | TrialGrant | registration date, workspace creation date |
| Product commercial state | Billing: PlanPrice / Subscription / SubscriptionItem / IntegrationSlot | plan name checks in feature code |
| Paid truth | verified provider webhook + Payment persistence | success redirect, frontend amount |
| Product access | Effective Entitlements | Plan, Payment, frontend date arithmetic |
| CRM capacity | effective `crm.integrations.max` + IntegrationSlots | number of Connection rows alone |
| CRM connection lifecycle | integration/runtime repository | billing item |
| Analytics facts | ingestion/analytics canonical records | Desktop calculations |
| Secrets | encrypted credential store / server config | API responses, Desktop storage |
| Audit | append-only audit log | application console logs |
| UI route availability | server snapshot mirrored by route guards | route guard as security |
| Billing change application | provider-confirmed subscription change webhook | HTTP change-plan response |

## 3. Canonical domain aggregates

### Identity

- User
- PasswordCredential
- EmailVerification
- PasswordReset
- AuthSession
- EmailChangeRequest

### Tenant

- Workspace
- WorkspaceMembership
- WorkspaceInvite

Workspace is the implementation aggregate for Blueprint Organization.

### Onboarding / Trial

- OnboardingProgress
- TrialGrant

### Billing

- Plan
- PlanPrice
- CrmAddonPrice
- Subscription
- SubscriptionItem
- IntegrationSlot
- CheckoutAttempt
- Payment
- PaymentAttempt
- PaymentWebhookEvent
- SubscriptionChangeRequest

### Entitlements

- EntitlementGrant
- EffectiveEntitlements
- AccessMode

### Integrations / Data

- Connection
- ConnectorCredential
- MappingProfile
- AuthorityPolicy
- CrossConnectionLinkRule
- RawIngestionEnvelope
- CanonicalRecord
- RecordIdentifier
- DataQualityIssue
- SyncJob
- SyncCursor
- MetricFact

## 4. Required dependency direction

```text
UI
 ↓
contracts / api-client
 ↓
API route composition
 ↓
domain service / module
 ↓
repository port
 ↓
DB adapter
 ↓
PostgreSQL
```

Rules:

- UI never imports DB.
- DB adapters may validate relational/domain invariants but do not decide product policy.
- Domain/service packages do not import Desktop/UI.
- Core domain must remain provider-agnostic.
- Payment provider adapters normalize external provider semantics into AERA events.
- Connector-specific behavior stays behind connector/runtime boundaries.

## 5. The most important separations

### User != Workspace

A User may have multiple Workspace memberships. Business data is workspace-owned.

### Payment != Access

Payment records money. Subscription records commercial lifecycle. Entitlements decide access.

### Plan != Entitlements

A plan identifies a commercial offer. Feature code never checks `planCode === ...`.

### Connection != IntegrationSlot

Connection is technical CRM state. IntegrationSlot is purchased capacity.

### Redirect != Payment success

The billing result page only polls backend checkout state. Only verified provider events mutate paid state.

### Frontend guard != Authorization

Desktop route guards improve UX. Every protected API endpoint still resolves session + membership + permission + entitlement.

## 6. Current route-composition debt

The package boundaries are healthier than the API entrypoint.

`apps/api/src/app.ts` currently owns too many unrelated routes and composition responsibilities.

After the Phase 8/9 reconciliation, split route registration without rewriting services:

```text
apps/api/src/routes/
  auth.ts
  account.ts
  workspaces.ts
  onboarding.ts
  billing.ts
  integrations.ts
  analytics.ts
  team.ts
  notifications.ts
  admin.ts
```

The route modules should receive already-composed services/repositories. Do not move domain logic into route files.

## 7. Current reconciliation result

The canonical stack is now:

```text
Phase 7 payment-provider-final
        │
        ▼
Phase 8 unified
        ├── Billing Center
        ├── checkout result
        ├── payment history
        ├── plan change
        ├── cancel/resume
        ├── Profile / Security / Company settings
        └── Team invitation foundation + 0018 account schema
        │
        ▼
Phase 9 Team reconciled
        ├── atomic invite capacity
        ├── invitation acceptance safeguards
        ├── role + status management
        ├── member removal
        ├── OWNER / ADMIN authority boundaries
        ├── Team audit events
        └── Desktop /settings/team
```

Canonical heads:

- Phase 8: `feat/product-logic-phase-8-unified`
- Phase 9: `feat/product-logic-phase-9-team-reconciled`

The old `feat/product-logic-phase-9-team` branch is superseded. Its useful behavior was reconciled without importing its stale migration history. No Phase 9 schema migration is required because member management reuses the canonical membership/invite schema already present through `0018_account_settings`.

## 8. Migration ownership rule

Migration numbers are global across the monorepo.

Never allow parallel branches to independently claim the same next migration number and then merge them blindly.

Reconciliation procedure:

1. choose the canonical parent snapshot;
2. order the business changes;
3. renumber conflicting migrations;
4. regenerate/repair snapshots;
5. verify `prevId` chain;
6. verify journal tags match real SQL filenames;
7. run PGlite and real PostgreSQL migration smoke;
8. only then open the replacement PR.

Current known collision:

- Billing UI branch: `0017_subscription_change_requests.sql`
- Account Settings branch: `0017_account_settings.sql`

## 9. Branching rule for remaining Blueprint work

One Blueprint implementation phase = one canonical head.

Temporary reconciliation branches may exist, but:

- no new product work starts on a stale phase branch;
- suffixes like `final`, `reconciled`, `v2` are temporary repair states, not permanent architecture;
- once a replacement is verified, superseded branches are closed/retired;
- every open phase PR must point to the actual canonical head;
- internal sync PRs are temporary plumbing and must not be confused with product phases.

## 10. Runtime gate

Static review is not production readiness.

The canonical stack still requires a real runner to execute on the exact candidate head(s):

- install with frozen lockfile
- format
- lint
- TypeScript typecheck
- unit tests
- contract tests
- PGlite migrations
- real PostgreSQL migration/race tests
- Desktop frontend build
- tracking build
- Rust fmt/clippy/tests
- Windows native release NSIS build
- end-to-end identity → workspace → onboarding → trial → billing → entitlement → integration flow

Until then, the correct label is **IMPLEMENTED / STATIC**.
