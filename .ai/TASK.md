# Current task — AERA v0.1 Real Product

**Goal:** turn the production-grade AERA foundation into the first genuinely usable product.

AERA v0.1 is considered usable only when a person can install the Windows app, authenticate,
create a workspace, connect a real external business system over REST API, map its data,
run synchronization, close/reopen the app, and see the same real normalized business data
and metrics after restart.

This phase is NOT about adding many named CRM integrations. The first production integration
surface is provider-agnostic: a Universal REST Connector.

## Non-negotiable end-to-end acceptance

On a clean Windows installation the following flow must work with no demo shortcuts:

1. Install AERA from the native Windows installer.
2. Launch the desktop app.
3. Register/sign in with a real production-capable auth flow.
4. Create or select a real workspace.
5. Choose how many business systems are expected: 1, 2 or 3. This remains editable later.
6. Click "Добавить источник".
7. Choose "REST API / своя система".
8. Configure a real HTTP API:
   - Base URL
   - authentication strategy
   - secret/token
   - one or more resources/endpoints
9. Test the connection against the real remote API.
10. Fetch a bounded schema/sample response.
11. Map external fields/states to AERA canonical entities.
12. Validate the mapping before activation.
13. Start an initial sync through the durable worker.
14. See sync progress/status in the desktop app.
15. See normalized real data in the dashboard.
16. Close the desktop app completely.
17. Backend sync/data persistence must continue to remain valid.
18. Reopen AERA and authenticate/session-restore correctly.
19. See the same persisted data, not a recreated demo.
20. Reconcile at least one dashboard number against the source system manually.
21. Add a second source and prove both sources coexist without provider-specific core logic.
22. A second source may be the same provider/account type with a different account.
23. Expected revenue and verified paid revenue must never be silently mixed.
24. Unknown/unavailable metrics must never be rendered as a real zero.
25. No provider credential may appear in the desktop bundle, logs, API responses or Git history.

Until this flow works end-to-end, the product is not considered sellable.

---

## Phase A — Production authentication

Replace demo authentication with a production-capable auth boundary.

Requirements:

- No production route may depend on the current demo session bootstrap.
- Registration/sign-in flow suitable for the Windows desktop app.
- Secure desktop session exchange.
- Access tokens short-lived.
- Refresh/re-auth mechanism.
- Logout revokes/clears local session.
- Workspace membership remains authoritative server-side.
- Owner/Admin/Viewer authorization remains enforced server-side.
- No provider secrets in auth tokens.
- Desktop session survives app restart safely where intended.
- Expired/revoked session gets a clear UI state and re-auth path.
- Deep-link or system-browser flow is preferred where appropriate.
- Never embed a privileged OAuth/client secret into the Tauri frontend.
- Production must continue to fail closed if auth configuration is missing.

Do not couple the architecture to one identity vendor in domain logic.
Vendor-specific implementation must live behind an auth adapter/service boundary.

Required tests:

- login success/failure;
- expired session;
- revoked session;
- cross-workspace access denied;
- viewer cannot mutate;
- desktop restart/session restore;
- logout;
- no demo user in production composition.

---

## Phase B — Universal REST Connector v1

Create a production generic REST connector that can connect unsupported/private business systems
without adding provider-specific core code.

### Supported auth strategies in v0.1

- Bearer token
- API key header
- Basic auth

OAuth2 for arbitrary custom REST systems may be deferred if it materially expands scope.
The connector contract must remain extensible for OAuth2 later.

### Configuration

A connection configuration must support:

- display name;
- base URL;
- auth strategy;
- encrypted credential reference;
- optional static safe headers;
- resource definitions;
- HTTP method: GET for ingestion v0.1;
- resource path;
- pagination strategy;
- response root/path;
- external ID path;
- updated-at path where available;
- created-at path where available;
- deterministic field mappings;
- optional state/status mapping;
- per-resource timeout;
- bounded page size;
- rate-limit aware backoff.

Never allow arbitrary customer JavaScript/code execution.

No raw arbitrary shell, eval, expressions or scripting.

### Resource types

The v0.1 generic REST connector should be able to map one or more external resources to:

- Customer
- Lead
- Opportunity
- Booking
- Order
- Outcome
- Payment
- ProductOrService
- StaffMember
- Location

The connector does not need every entity to be present.
Capabilities derive from configured/validated resources.

### SSRF/security requirements

This is critical because users supply Base URLs.

- Block loopback by default.
- Block link-local and cloud metadata IPs.
- Block RFC1918/private networks by default in cloud mode.
- Resolve DNS safely and protect against DNS rebinding where feasible.
- Restrict protocols to HTTPS by default; HTTP only via explicit development policy.
- Reject file://, ftp:// and other schemes.
- No forwarding AERA cookies/tokens to provider endpoints.
- Sensitive headers must be constructed server-side.
- Follow redirects only under a safe redirect policy.
- Bound response body size.
- Bound request timeout.
- No provider response may cause arbitrary code execution.
- Redact auth headers/secrets from logs and exceptions.

Tests must explicitly cover SSRF denial cases.

---

## Phase C — Connection wizard in Windows desktop

Replace demo-only integration setup with a real usable flow.

Screen flow:

1. Integrations.
2. "Добавить источник".
3. Source type:
   - REST API / своя система
   - official connectors can remain listed as "coming later" only if clearly non-clickable;
     do not fake support.
4. Connection details.
5. Authentication.
6. "Проверить соединение".
7. Resource endpoint configuration.
8. Fetch sample/schema.
9. Mapping.
10. Status/state mapping.
11. Validation.
12. Review.
13. Activate.
14. Initial sync.
15. Open dashboard.

The UI must show:
- validation errors near the relevant field;
- no raw secrets after save;
- connection health;
- last sync;
- sync progress/state;
- actionable auth/mapping errors.

No giant technical JSON editor as the main UX.
An advanced raw JSON preview may exist behind an advanced/debug disclosure.

---

## Phase D — Mapping engine UI/API

Build a real mapping flow over the existing canonical model.

For a sample payload the user must be able to map:
- external id;
- amount/value;
- timestamp;
- customer/entity relationship identifiers;
- native status/state;
- currency when present;
- source identifiers where present.

Mapping validation must catch:
- missing external id;
- invalid amount type;
- unparseable timestamps;
- unsupported entity type;
- duplicate/ambiguous critical mappings;
- unsupported status transitions.

Mapping profiles remain versioned.
No silent historical reinterpretation after a mapping change.

A mapping edit that changes historical semantics must:
- show impact;
- require confirmation;
- enqueue bounded reprocessing;
- retain audit history.

---

## Phase E — Real synchronization UX

Initial sync must use the existing durable queue and restart-safe connector runtime.

Desktop must never perform the provider sync itself.

UI states:
- queued;
- syncing;
- partial;
- succeeded;
- rate limited;
- action required;
- mapping required;
- failed;
- stale.

Initial history:
- bounded default, preferably 90 days where endpoint semantics permit;
- user should not accidentally request "all history forever".

The UI should show:
- records fetched;
- records normalized;
- warnings;
- last successful sync;
- freshness;
- retry/reconciliation state where useful.

No endless spinner.

---

## Phase F — Real dashboard data

Remove demo assumptions from the normal production path.

Dashboard should be populated only from normalized canonical data.

At minimum, when capabilities exist:
- customers;
- leads/business intents;
- completed outcomes;
- verified paid revenue;
- expected revenue;
- repeat customers;
- funnel conversion;
- data freshness;
- attribution coverage where tracking/linkage exists.

Trust classes stay visible:
- VERIFIED
- OBSERVED
- ATTRIBUTED
- DERIVED
- ESTIMATED
- DEGRADED
- UNAVAILABLE

Production UI must never show fictional demo values without an explicit DEMO workspace marker.

---

## Phase G — Two-source acceptance

Before this PR may be considered complete, demonstrate two simultaneous real/generic REST sources.

Required test scenario:

Source A exposes:
- customers;
- opportunities/orders;
- expected commercial value.

Source B exposes:
- payments;
- verified paid amounts.

AERA must show, for the same linked outcome where mapping allows:

Expected value: e.g. 30,000
Verified paid revenue: e.g. 27,000

It must never display 57,000 as one revenue metric.

If entities cannot be deterministically linked:
- both source facts may exist;
- financial attribution/linkage must remain unresolved;
- AERA must not invent the relationship.

---

## Phase H — Production composition

Production services must start only with explicit configuration.

Required:
- database;
- encryption key;
- auth configuration;
- connector/runtime registry;
- allowed desktop origins;
- server URLs;
- tracking config if tracking enabled.

No production demo provisioning.
No silent fallback to MemoryTenantStore.
No random in-process encryption key in production.
No in-memory source of truth for production sessions, mappings or connector state.

---

## Phase I — Billing/pricing boundary

Commercial prices are fixed in docs/product/PRICING.md for product planning.

This PR does NOT implement payments/subscription charging yet.

Do:
- preserve entitlements in a provider-independent model;
- avoid hard-coding plan prices throughout UI/business logic;
- keep future billing adapter boundaries clean.

Do not:
- build Stripe/YooKassa billing in this phase;
- block core v0.1 usability behind unfinished payments;
- fake trial expiration behavior.

---

## Explicitly out of scope for this PR

- named amoCRM / Bitrix / МойСклад / YCLIENTS production connectors;
- CSV/XLSX importer (next fallback after REST);
- arbitrary OAuth2 connector builder if it delays REST v1;
- ad spend connectors;
- website attribution expansion beyond what foundation already supports;
- write-back to provider systems;
- AI Analyst;
- autonomous actions;
- full billing/payment processor;
- mobile app;
- macOS release;
- auto-updater;
- code signing certificate purchase;
- custom report builder.

---

## Verification requirements

The branch must retain the billing-independent verification approach.

Required before acceptance:

- pnpm install --frozen-lockfile
- pnpm format:check
- pnpm lint
- pnpm typecheck
- pnpm test
- pnpm test:contracts
- pnpm build:desktop
- pnpm build:tracking
- real PostgreSQL concurrency suite where required
- Windows native Tauri/NSIS build on HOME-PC or equivalent native Windows environment
- install + launch smoke on Windows
- exact verified SHA recorded
- clean worktree

GitHub-hosted Actions billing is NOT a release dependency.
Do not re-enable automatic hosted workflows merely to obtain green badges.

---

## Definition of done

AERA v0.1 from this branch is complete only when we can demonstrate:

Windows install
→ real login
→ real workspace
→ real REST API credentials
→ connection test
→ sample/schema
→ canonical mapping
→ initial durable sync
→ persisted normalized data
→ real dashboard
→ close/reopen desktop
→ data still present
→ second source
→ combined but provenance-safe metrics

No mocks may be required for this acceptance path.
