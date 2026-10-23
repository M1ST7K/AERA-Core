# Current AERA Core architecture — 2026-10-23

Status: **current-main runtime map with explicit production skew**. This document supersedes `CURRENT_ARCHITECTURE_2026-10-11.md` for current engineering decisions; the older file remains a historical snapshot.

## Release identity

- Canonical Core `main`: `9def2d9fa3dcf1a76844fc48461defe1d497a351`.
- Production Core at the time of this document: `113b00347a829391724fd3cf51b7a3c5c2935eff`.
- Website production already contains the Major 2–9 clients. Therefore the Core/Website release pair is **not production-synchronized yet**.
- Do not call a Major 2–9 Website capability production-ready until Core production reports a compatible SHA and the combined smoke/contract matrix passes.

Production truth is always the deployed health SHA plus database/smoke evidence, not branch position.

## Repository boundary

Core is the only shared backend authority used by Website, Desktop, Mobile and Telegram. Client repositories remain independent and must not share UI/platform changes in one PR. A Core change may expose provider-neutral contracts; clients consume them separately.

## Runtime topology

```mermaid
flowchart TB
  subgraph Clients[Independent clients]
    WEB[AERA Website\nNext.js + same-origin BFF]
    DESK[AERA Desktop\nTauri + typed API client]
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

The current product writer for contacts, companies and deals is the `crm_*` family. The earlier `native_*` records remain historical storage and are not the product write path. Records/import flows write through the canonical CRM service/store, with versions, idempotency, tenancy and audit.

The reconciliation head `9def2d9…` is the canonical choice; old alternative Major 3 PRs based on `113b003…` are superseded and must not be merged back.

### Work

Work owns tasks, notes/activity, record-facing work state, saved views, import/export, duplicate handling and related workspace-scoped operations. It must reference the canonical CRM records rather than create a second CRM authority.

### Automation, forms and leads

Core owns lead persistence, dedup, routing, form definitions/public submissions, workflow definitions/enrolment/runs, preview, retry, confirmation/idempotency and audit.

Important boundary: email/message actions may enqueue an outbox item but are not `sent` without transport/provider acceptance. Telephony/chat/provider ingestion must not fabricate delivery.

### Sales operations

Core owns typed sales mailboxes/templates/messages, conversations, calls, sequences, meetings, playbooks, scoring, goals and forecast state.

Important boundary: queue/record state is not provider delivery. No UI may label a queued message or sequence step as sent unless a verified transport/provider event exists.

### Customer commerce / revenue operations

Customer products, quotes, invoices, payment state, customer subscriptions, approvals, portal/acceptance, idempotency and commerce audit are a separate book from AERA billing.

Current reconciliation writes customer commerce through the canonical commerce object/store path. Payment links may remain `provider_not_configured`; they are not a real acquiring success path until a provider is connected. E-sign is not implied by click-to-accept.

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

## Migration line after production `113b003…`

The current `main` adds migrations `0031` through `0043`. The new line is predominantly additive tables, indexes and constraints:

- analytics explorer;
- native/historical records;
- automation;
- relational sales;
- customer lifecycle;
- platform phase 5;
- customer commerce;
- work records;
- canonical CRM foundation;
- record access;
- service desk;
- CRM cabinet reconciliation state;
- reconciled commerce objects.

A production rollout across this range requires a verified database backup and restore path before migration. The canonical deploy script keeps an application rollback image, but schema changes are not automatically undone by a code rollback.

## Known release blocker — Core deploy credential

As of 2026-10-23 the production checkout `/srv/aera` is clean at `113b003…`, but its Git remote is the old private HTTPS URL and the deploy account has no Core GitHub read credential. The Website deploy key is repository-scoped and correctly cannot read Core. Agent forwarding is also unavailable.

Do **not** weaken repository isolation or copy private source manually to bypass this. Provision a dedicated read-only Core deployment credential (deploy key or equivalent least-privilege GitHub App/machine credential), then fast-forward the clean checkout and use `infra/deploy/deploy.sh`.

A pre-migration PostgreSQL custom-format backup was created and verified before the blocked rollout attempt:

- `/home/aera-deploy/backups/aera-before-major2-9-20261023T1930Z.dump`
- mode `0600`
- SHA-256 `6b28239b665b259cea214e904acc7ea68da02c27ac8051d2df9ae8bd0f1b224c`

This backup is operational evidence, not a substitute for testing the candidate.

## PR hygiene

Alternative Claude PRs #173, #174, #175 and #177 were based on the older production generation and are superseded by the reconciled current `main`; they are closed and retained only as historical implementation/test evidence.

Older Blueprint/Signals/Investigations drafts are not automatically superseded by the current Majors. They must remain explicitly non-mergeable until intentionally rebased/re-scoped; do not merge an old stacked branch merely because CI is infrastructure-red.

Desktop-specific draft work does not belong in Core going forward. Any future Desktop UI continuation must be recreated in the Aera-Desktop repository rather than merged from Core.

## CI and branch protection

Hosted CI still has the known zero-step runner-allocation failure pattern. A run with no allocated runner / no executed steps is not repository failure evidence, but it is also not green verification. Any actual executed failing repository step remains a blocker.

`main` is currently not protected. After executable CI is restored, enable PR-only changes, required real checks and no force-push. Do not make a permanently red infrastructure check required before the runner problem is fixed.

## Production acceptance required after synchronization

After the Core deploy credential is provisioned and `main` is deployed, acceptance must verify the combined Website/Core release rather than only historical branch tests:

1. Core `/v1/health` reports the deployed exact SHA; API and worker are healthy.
2. Database migrations complete once and the Core checkout stays clean.
3. Existing auth/workspace/security/billing/source/Ask AERA/Revenue Control flows still pass.
4. Analytics Explorer, Records, Work, Automation, Sales, Revenue Operations, Marketing, Service and Platform BFF/API routes are exercised against the deployed Core.
5. Permission-denied, empty, partial, stale, unavailable, retry and destructive-confirmation states are checked.
6. No queued provider action is presented as sent/paid/delivered without provider evidence.
7. Website and Core production SHAs are recorded in their separate Obsidian projects.

Until items 1–7 pass, the new Major 2–9 capability set is implemented in `main` but not fully production-accepted.
