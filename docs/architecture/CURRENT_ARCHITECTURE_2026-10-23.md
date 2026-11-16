# AERA Core architecture snapshot — 2026-10-23 (historical)

Status: **historical checkpoint from 2026-10-23**, not authoritative for the current production SHA or later migrations. The superseded 2026-10-11 snapshot was removed from `main`; see [`CURRENT_ARCHITECTURE.md`](./CURRENT_ARCHITECTURE.md) and the current Core Obsidian status before making changes.

## Release identity

- Reconciled Major 2–9 runtime feature head: `9def2d9fa3dcf1a76844fc48461defe1d497a351`.
- Core production runtime: `11f7874b12b35799f70daeb17a42e6d66eafbfbe` (the reconciled runtime plus the first current-architecture docs merge).
- Website production: `a7b4104f6e7f305f87668fad4763edc20056d6f7`.
- Core and Website are now **release-synchronized at runtime/schema/route-wiring level**. The former `113b003…` ↔ Website release skew is closed.
- A later Core `main` may be ahead of `11f7874…` by documentation-only commits. Production truth is the deployed health SHA plus database/smoke evidence, not branch position.
- Authenticated business-path acceptance is still a separate gate; route presence and deployment health are not a substitute for a signed-in end-to-end acceptance run.

## Repository boundary

Core is the only shared backend authority used by Website, Desktop, Mobile and Telegram. Client repositories remain independent and must not share UI/platform changes in one PR. A Core change may expose provider-neutral contracts; clients consume them separately.

Desktop- or Mobile-specific UI must not be implemented in Core. Historical PRs that crossed this boundary are closed and retained only as reference.

## Runtime topology

```mermaid
flowchart TB
  subgraph Clients[Independent clients]
    WEB[AERA Website\nNext.js + same-origin BFF]
    DESK[AERA Desktop\nseparate repository]
    MOBILE[AERA Mobile\nseparate repository]
    TG[Telegram Bot / Mini App]
  end

  subgraph Core[AERA Core]
    API[apps/api\nHono API]
    WORKER[apps/worker\nsync + durable jobs]
    AUTH[Identity / sessions / 2FA]
    WORKSPACE[Workspace / membership / permissions]
    BILL[AERA subscription billing + entitlements]
    CONNECT[Connections / OAuth / ingestion]
    ANALYTICS[Semantic analytics + Revenue Control]
    CRM[Canonical CRM: crm_*]
    WORK[Tasks / notes / import / export / duplicates]
    AUTO[Automation / forms / leads / workflows]
    SALES[Sales operations]
    COMMERCE[Customer commerce / revenue operations]
    LIFECYCLE[Marketing + service lifecycle]
    PLATFORM[Custom objects / datasets / access / SSO / content]
  end

  PG[(PostgreSQL\nworkspace-scoped stores + audit)]

  WEB --> API
  DESK --> API
  MOBILE --> API
  TG --> API

  API --> AUTH
  API --> WORKSPACE
  API --> BILL
  API --> CONNECT
  API --> ANALYTICS
  API --> CRM
  API --> WORK
  API --> AUTO
  API --> SALES
  API --> COMMERCE
  API --> LIFECYCLE
  API --> PLATFORM
  WORKER --> CONNECT
  WORKER --> PG
  API --> PG
```

## Current authorities

### Identity, workspace and security

Core owns authentication, rotating sessions, registration/verification/recovery, workspace lifecycle, membership lifecycle, role/permission checks, server-side tenancy, 2FA/security state and audit. Client-side hiding is never authorization.

### AERA billing and entitlements

AERA subscription billing is a separate accounting book from customer commerce and from Revenue Control. Provider payment events, subscription state and effective product access remain server authority. Recovery/account surfaces may remain reachable when product access is blocked according to their explicit route policy.

### Connections and ingestion

Provider credentials stay server-side and encrypted. OAuth state/PKCE, generic OAuth, Google Analytics selection, WooCommerce keys and other provider connection flows terminate in Core. Website BFF routes forward session-bound requests; they do not become provider authority.

### Analytics and Revenue Control

Canonical normalized data feeds deterministic analytics. Unknown values remain `null`/unavailable instead of becoming zero. Trust/provenance/freshness metadata stays part of the contract. Revenue Control remains distinct from AERA subscription billing and from customer commerce.

### Canonical CRM

The product writer for contacts, companies and deals is the `crm_*` family. The earlier `native_*` records remain historical storage and are not the product write path. Records/import flows write through the canonical CRM service/store, with versions, idempotency, tenancy and audit.

The reconciliation head `9def2d9…` is canonical. Old alternative Major 3/commerce/access PRs based on the previous production generation are superseded and closed.

### Work

Work owns tasks, notes/activity, record-facing work state, saved views, import/export, duplicate handling and related workspace-scoped operations. It references canonical CRM records instead of creating another CRM authority.

### Automation, forms and leads

Core owns lead persistence, dedup, routing, form definitions/public submissions, workflow definitions/enrolment/runs, preview, retry, confirmation/idempotency and audit.

Important boundary: email/message actions may enqueue an outbox item but are not `sent` without transport/provider acceptance. Telephony/chat/provider ingestion must not fabricate delivery.

### Sales operations

Core owns typed sales mailboxes/templates/messages, conversations, calls, sequences, meetings, playbooks, scoring, goals and forecast state.

Important boundary: queue/record state is not provider delivery. No UI may label a queued message or sequence step as sent unless a verified transport/provider event exists.

### Customer commerce / revenue operations

Customer products, quotes, invoices, payment state, customer subscriptions, approvals, portal/acceptance, idempotency and commerce audit are a separate book from AERA billing.

Customer commerce writes through the reconciled commerce object/store path. Payment links may remain `provider_not_configured`; they are not a real acquiring success path until a provider is connected. Click-to-accept is not an e-sign vendor.

### Marketing and service lifecycle

Segments, campaigns, journeys, marketing queues, tickets, SLA, knowledge, feedback and customer-health resources are Core-owned. A queued send/spend is not confirmed without provider evidence and audit identity.

### Advanced platform

Core owns custom objects, saved datasets, first-party extensions, data quality reads, enterprise permission sets, assertion-based company sign-in, platform automation and public content state.

Current limitations are explicit:

- company sign-in is a verified compact RS256 assertion flow, not full SAML XML;
- platform message steps are stored/audited but not delivered to email/Telegram;
- extensions are a small first-party set, not a marketplace;
- there is no theme designer;
- permission sets do not grant `billing.manage`.

## Migration line deployed on 2026-10-23

The production rollout from `113b003…` to `11f7874…` applied migrations `0031` through `0043` using the canonical deploy path. This line added analytics explorer, historical/native records, automation, relational sales, customer lifecycle, platform phase 5, customer commerce, work records, canonical CRM, record access, service desk, CRM cabinet reconciliation state and reconciled commerce objects.

Production evidence after deploy:

- `drizzle.__drizzle_migrations` contains `44` rows;
- API, worker and PostgreSQL containers are healthy;
- public and loopback `/v1/health` report exact Core SHA `11f7874b12b35799f70daeb17a42e6d66eafbfbe`;
- the expected `crm_*`, `commerce_*`, `automation_*`, `sales_*`, `service_*` and `work_*` table families exist;
- `/srv/aera` is clean on `main` at the deployed SHA.

A verified pre-migration PostgreSQL custom-format recovery point is retained:

- `/home/aera-deploy/backups/aera-before-major2-9-20261023T1930Z.dump`;
- mode `0600`;
- size `479183` bytes;
- `pg_restore -l` verification passed;
- SHA-256 `6b28239b665b259cea214e904acc7ea68da02c27ac8051d2df9ae8bd0f1b224c`.

The deploy script retains the immediately previous application image as `aera-app:rollback-20261023T194751Z`. Schema rollback is not implied by application-image rollback; the database backup remains the migration recovery point.

## Production deployment identity

Core production now uses its own repository-scoped read-only deploy key. The production remote is `git@github.com:M1ST7K/AERA-Core.git`; Website credentials are not reused. The private Core deployment key remains on the VPS and is not part of repository or Obsidian content.

This closes the former deploy-credential blocker without weakening Website/Core repository isolation.

## Website ↔ Core route wiring evidence

After the Core rollout, unauthenticated probes through the public Website BFF reached the deployed Core and returned the expected authorization boundary (`401`) for all new product contours rather than `404`/`503`:

- Analytics;
- Records/CRM;
- Work;
- Automation;
- Sales Operations;
- Customer Commerce / Revenue Operations;
- Customer Lifecycle / Marketing;
- Service;
- Platform.

Direct Core probes also confirm the actual Work route family (`/workspaces/:workspaceId/tasks`, not `/work/...`) and Platform route family (`/workspaces/:workspaceId/custom-objects`, not `/platform/...`) are registered and protected.

This proves production route/transport compatibility. It does **not** prove signed-in business semantics, permissions, destructive flows or provider delivery.

## PR hygiene

The obsolete merge surface was removed on 2026-10-23:

- alternative Major PRs #173, #174, #175 and #177 are closed;
- Desktop-in-Core PRs #69 and #70 are closed as repository-boundary violations for future work;
- stale stacked Stage 3B / Blueprint containers #64–#68, #71–#73 and #76 are closed as merge candidates.

Their branches/history may remain as reference, but any useful future Signals/Investigations or other work must start from current Core `main` and current authority/storage contracts rather than reviving an old stacked PR.

## CI and branch protection

Hosted CI still has the known zero-step runner-allocation failure pattern. A run with no allocated runner / no executed steps is not repository failure evidence, but it is also not green verification. Any actual executed failing repository step remains a blocker.

`main` is currently not protected. After executable CI is restored, enable PR-only changes, required real checks and no force-push. Do not make a permanently red infrastructure check required before the runner problem is fixed.

## Production acceptance status

Completed production-level checks:

1. Core exact-SHA health is green; API and worker are healthy.
2. Migrations completed and the Core checkout is clean.
3. Website and Core are synchronized at runtime/schema/route-wiring level.
4. Public Website BFF probes for Analytics, Records, Work, Automation, Sales, Revenue Operations, Marketing, Service and Platform reach Core and fail only at the expected unauthenticated boundary.
5. Deployment and rollback/backup evidence are recorded.

Still required before calling every Major 2–9 business path fully production-accepted:

- authenticated old-foundation regression: auth/workspace/security/billing/connections/Ask AERA/Revenue Control;
- authenticated happy paths for Analytics Explorer, Records, Work, Automation, Sales, Revenue Operations, Marketing, Service and Platform;
- permission/tenancy/error/empty/partial/stale/unavailable/retry/destructive-confirmation states against production data/session boundaries;
- confirmation that UI never presents queued provider operations as sent/paid/delivered without provider evidence;
- executable combined browser/visual regression once CI/browser infrastructure is available.

Until those signed-in checks run, deployment compatibility is green but full business-path production acceptance remains intentionally partial.
