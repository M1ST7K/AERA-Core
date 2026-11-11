# ADR-024 — ASK AERA server-owned, permissioned read tools

Status: **Phase 0 scoped for code merge; model use of cabinet data ACCEPTED by the owner on 2026-11-11 (see last section)**
Date: 2026-11-09
Owner: AERA-Core only. Related: #402, #401, #368, original #403.

## Current-main decision

The original Phase 0 allowlisted, read-only HTTP surface exposed three typed tools:
`sources.status` (integrations.read), `metrics.snapshot` (analytics.read) and
`products.sales_coverage` (analytics.read, explicitly unverified).
The server enforces a live authenticated session, active workspace membership,
workspace role permissions, current product entitlement and repeat authorization
before returning the answer. Ordinary Ask replies and model-bound calls also
recheck the live session, role and product entitlement. No user-supplied SQL, provider URL, generic
command, archived row or delegated provider operation is accepted.

`products.sales_coverage` reports only configured source health, NEVER paid
sales, complete inventory or verified provider permissions. A member who cannot
inspect integrations receives no source names, counts or connection identities.
Source identities are validated against the current tenant. The catalog caps at
50 items, signals truncation, and detects ERP presence across the full
authorized set. The API uses no-store responses, actor/workspace throttling,
and a minimal audit with tool name and status, not payload.

## Follow-up: multi-source canonical discovery and aggregation (2026-11-09)

Core adds `sources.capabilities` (integrations.read) and `records.aggregate`
(records.read **AND** integrations.read **AND** analytics.read). These are
first-party, server-owned tools in addition to the Phase 0 three. The source
catalog enumerates every active configured connection using paginated,
connection-ID keyset reads. It enumerates supported canonical types for all
connector families and validated REST resource identifiers without returning
base URLs, headers, credentials or raw payloads. Both provider-token
permissions and field permissions remain **not_verified**: connection flags
and presets are NOT an effective grant or evidence of complete provider reads.

`records.aggregate` groups already-persisted canonical facts by connection,
canonical type and normalized outcome state. A validated 7/30/90-day window is
clamped to the customer's history entitlement, and optional canonical type,
connection ID or after-cursor filters are strictly typed. Both PostgreSQL and
the test memory repository implement the same tenant/source/type/time-scoped
count-only contract. PostgreSQL uses `GROUP BY` over filtered canonical rows
and never materializes canonical identifiers, free text, customer labels or
money in the Ask process. No arbitrary SQL, JSON field paths, network URLs or
provider REST calls are accepted. A 50-source per-page limit has an explicit
resume cursor; last-page exhaustion does NOT prove provider completeness.

The main Ask dialogue can answer narrowly recognized "which data/integrations
are available" and "record counts by source/type" questions **deterministically
inside Core** without a model call or AI quota. Backend HTTP post-read
session/role/product-entitlement re-authorization remains mandatory. This
read expansion neither proves source/field-specific token rights nor permits
raw document/PII exposure to an external LLM or any source mutation.

**Incomplete:** the full #402 capability/field authorization lattice, each
provider's native historical and on-demand read adapters, per-purpose
disclosure consent, verified sales/returns reconciliation (#401/#368),
confirmed external write proposals (ADR-023), live provider 200/403/429
acceptance, and executed exact-head Vitest/TS/build/DB E2E. Do not call the
new tools "all provider records available", turn unverified into verified,
or deploy without separate signoff.

## Follow-up: timeline and explicit first-party field consent (2026-11-09)

Core #477 adds `records.timeline`: tenant-scoped SQL/keyset pages of already
stored canonical events across all connected source families. It exposes only
canonical record ID/type/state/times and never source payloads, PII attributes
or financial values. It is not provider-native live read or proof of completeness.

The next scoped Core phase adds `records.inspect` for an **explicitly
owner-authorized list of canonical fields on one existing stored record**.
Its catalog is defined in `@aera/domain`, not dynamically by prompts; the
`sources.capabilities` inventory lists per-canonical-type **candidate**
first-party fields (owner consent required, upstream field presence and token
rights unverified), so consumers can render honest coverage rather than infer
a permission from connector metadata. The
actor must be the current workspace owner with
`records.read ∩ analytics.read ∩ integrations.read ∩ integrations.manage`.
A separate authenticated `POST /ask-aera/field-consents` requires exact
confirmation, entity/type/field scope and a TTL ≤30 days. Grants are separate
from normal sync consent and limited to `first_party_answer`. The database
revalidates active owner membership under a row lock and guards revisions across
reconsent/revoke; mid-request auth/audit failures use revision CAS compensation.
The reader checks the grant before and after fetching a single tenant- and
connection-scoped canonical row; private fields not explicitly requested are
omitted from the response. Revocation invalidates the read permission, not the
original integration sync data.

Explicitly consented display labels/native statuses/campaign identifiers may
themselves be business-sensitive or personal text and must be displayed **only
to the authenticated first-party owner**. No permission for external model
disclosure, general-purpose search, provider-native documents, export,
automated actions or raw attachments is implied. `modelDisclosureAllowed=false`,
`providerTokenPermissionsVerified=false`, and
`sourceCompletenessVerified=false` remain mandatory. Field inspection cannot
produce verified product sold units or paid revenue without independent
source reconciliation (#401/#368).

Code-only milestone pending exact-SHA Vitest, PostgreSQL migration tests, live
provider token/field reconciliation and legal acceptance. Do not deploy until
separately authorized. Universal #402 and the provider-native adapters remain
OPEN after this phase.

## Follow-up: encrypted MoySklad provider-native scalar fields (2026-11-09)

ASK's canonical 13-type model does not contain every original business field.
The new **provider-specific** `moysklad.native_inspect` read tool and the
archived-connection `/moysklad/archive/ask-fields` endpoints expose a bounded
first-party *scalar* subset of the original encrypted archive for every
fixed-catalogue MoySklad collection, including document positions by UUID.
They do not issue an on-demand provider GET or infer net paid revenue, SKU
sales rankings, stock correctness, currency, consent over nested arbitrary JSON,
or read completeness.

Reading requires **two independent owner grants**: the encrypted MoySklad
archive's enabled, unexpired, collection-specific storage consent, and an
ASK purpose `first_party_answer` per-collection native field grant (TTL ≤30
days, restricted to the archive expiry, exact confirmation). Both are
tenant/connection scoped; the ASK grant pins the archive consent generation.
Reconsent, expiry, revoke, owner downgrade, disabled workspace or disconnected
provider must result in no row. Each read decrypts just one AES-256-GCM
record by a fixed UUID after an initial grant check, emits only separately
approved, bounded top-level scalar fields plus a validated assortment UUID,
and rechecks the grant/owner after opening. The API independently reconstructs
the fixed output DTO to reject extra provider keys or accidental secrets.
Creation, revoke and revision-CAS compensation are audited atomically in
PostgreSQL; an invalid/expired session fails closed.

The dedicated native endpoints exist only when
`AERA_MOYSKLAD_ARCHIVE_ENABLED=true` (default **OFF**) and are covered by
the existing subscription-frozen guard. Standard ASK
`/workspaces/:id/ask-aera/tools` applies its usual session/role/product
reauthorization to `moysklad.native_inspect`, and never forwards the
decrypted result to Cloud.ru, MCP or an external write executor. Client
application interfaces remain independent. Do not present this as
"all native fields", "all connected providers", "provider permission verified"
or complete #402/#368/#401 until explicit live owner/token/consent, 403/429,
retention, data-reconciliation and legal/provider acceptance succeed.
The new DB migration 0084 is code-only until separately authorized deployment.

## Follow-up: direct business-field questions with the existing owner grant (2026-11-09)

ASK's normal chat path now handles **explicit exact-record field questions** in
the first party: for example, the amount of a specific payment or the native
status of a specific order, with both the canonical AERA record ID and source
connection ID supplied by the user. The server recognizes a **closed
canonical entity type + supported field intent**; free-form SQL, arbitrary
provider paths, fuzzy identity matching and implicitly reading all fields are
still prohibited. The question maps directly to the existing `records.inspect`
tool, with the caller's authenticated actor ID, owner-only compound permissions,
matching live field grant and separate DB owner/connection/record/revision checks.
No new grant is inferred from a question.

This deliberately **does not reuse** the older standalone
`feat/ask-canonical-business-facts-20261109` approach as-is: reading
`getCanonicalBusinessFact` values solely on generic analytics permissions
would bypass the independent per-field owner authorization introduced in #479.
The first-party answer lists only granted requested scalar values, clearly
identifies minor currency units, and marks provider reconciliation, paid-revenue
verification and AI disclosure as unverified. Missing consent is an unavailable
result, never guessed from a metric. Recognized `sources` answers are kept
out of external-model history; back-end chat routes repeat session/role/product
authorization after field reads.

Chat messages lacking the server's field reader cannot unlock values; client
integrations still need their own UX under their separate repositories.
This addition does not supply unapproved provider-native fields, write actions,
owner consents, SKU reconciliations, full #402 coverage, or production acceptance.
Tests are fixtures until executed on the exact SHA.

## Follow-up: durable canonical field-read audit and revoke fence (2026-11-09)

The owner-consented `records.inspect` data-plane now records an
`ASK_FIELD_READ` audit **before returning any authorized field values**,
including calls through ordinary first-party Ask chat. The final actor
membership and per-type, per-source consent revision are rechecked under
PostgreSQL row locks in a transaction shared with a metadata-only audit insert.
Source/tenant/record status and the canonical record's `updatedAt` are
rechecked: if the record was deleted or changed while the original projection
was being prepared, fail closed instead of returning stale monetary data.
Grant revocation/renewal use the same consent lock, so they cannot interleave
between the final authorization and audit. An audit insert failure propagates
and no response is released.

Audit details include only actor ID, connection+canonical type, purpose,
field count and the bounded single-record scope. They deliberately do NOT
store the record's contents, the requested fields, record native ID, money,
customer labels, consent revision or provider credentials. Neither first-party
field grants nor this audit authorize external model use. PGlite tests cover
successful reads, denied reads, deletion and source-update races; these fixtures
must still be **executed on the exact SHA** before release. Production unchanged.

## Cross-provider native REST resource reads (2026-11-09, feature OFF)

The REST connector is common to catalog integrations: CRM, commerce, ads,
analytics and service providers. The new **`sources.resource_page`** read tool
works over a server-validated resource **saved with the specific connection**.
It is not a MoySklad-specific endpoint. Read candidates are included alongside
all other, including non-REST/native providers, in `sources.capabilities`.
Non-REST systems still have the shared canonical count/timeline/field reads
and explicitly remain `canonical_only_native_adapter` for native-only detail
until their own adapter is implemented.

A separate `ask_source_native_consents` grant (migration **0085**, not yet
deployed) requires a current owner + active workspace, exact connection,
saved REST resource key, top-level scalar fields, first-party purpose
`first_party_answer`, ≤30-day expiry, immutable config/source-identity digest,
versioned consent and transactional audit. Where a legacy connection lacks a
verified source identity, the grant also pins the ciphertext IV/authentication
tag/key version and credential rotation epoch; replacing or refreshing those
credentials requires re-consent rather than silently switching accounts.
Reconnecting or changing a
resource, downgrading the owner, deleting/disconnecting the source, revoking
the grant or rotating authorization invalidates access; mid-request grant
revocation discards fetched rows. Consent POST/GET/DELETE never exposes
revision or configuration digest. Production binding
`AERA_ASK_REST_NATIVE_ENABLED` is **OFF by default**. Any deployment or
switch needs separate owner approval and a real source security review.

Execution only uses the existing REST connector's HTTPS egress and vault.
The client cannot supply a URL, HTTP method, SQL query, nested JSON path or
credential. Only existing **GET** list resources with supported page/offset
pagination or a single page are admitted. POST-to-search endpoints,
cursor/next-URL sources, daily/TSV reports and unsupported auth flows are
explicitly not available through this phase; never claim they are empty.
Up to 25 scalar rows, 16 approved top-level fields and a bounded page number
are accepted, and extra provider rows fail rather than being silently dropped.
Secrets, contact/medical fields and nested objects are excluded. The tool
rechecks the owner grant after the provider call and independently projects
the returned DTO before the authenticated HTTP response. Provider 403
(permission), 429 (backoff), expired OAuth and unavailable resources produce
different non-affirmative states. There is no automated action, external
mutation, raw document upload or LLM disclosure.

**Important:** a successful page is not proof of complete source coverage,
a token's full read scopes, a reliable paid-sale metric, a confirmed account
identity or privacy/legal acceptance. `modelDisclosureAllowed=false`,
`sourceCompletenessVerified=false` and
`providerTokenScopesVerified=false` are compulsory. This does **NOT**
close epic #402, archive #368 or verified products #401. A provider-by-provider
live 200/403/429/large-paging matrix, native-only adapter support, typed
cursor/POST-report read adapters, privacy/retention acceptance, exact-SHA
executed tests/migrations and a separately authorized deploy remain required.

## First-party Ask chat for all supported REST resources (2026-11-09)

The existing `sources.resource_page` typed tool now has a bounded **ordinary
Ask AERA** text bridge for every validated REST integration, irrespective of
provider brand/category. The owner explicitly supplies the immutable connection
ID, saved resource key and selected scalar fields, e.g.
`Покажи поля name, amount ресурса orders источника conn_shopify`
(English: `show fields name, amount resource orders source conn_shopify page 2`).
The parser cannot infer a provider identity from display labels, create grants,
select a URL/method/SQL/unknown nested field, issue a write or follow a prompt.
Maximum four fields in chat; typed REST tool retains its separately validated
16-field max. Provider page results are rendered deterministically with only
six displayed rows and 56 characters per value (remaining page rows via
authenticated typed API), HTML escaping, source metadata, 403 vs 429 vs
missing-grant explanations, no false source-completeness or paid-sales claims.

A natural request is subject to **exactly the same** owner/RBAC intersection,
active independent field/resource consent and revision checks inside the tool,
then the authenticated HTTP path rechecks session/role/product. External LLM
calls and model quota are bypassed. The `sourceNativeRead` implementation
remains behind **OFF-by-default** `AERA_ASK_REST_NATIVE_ENABLED`; without an
authorized release the chat explains that provider-native reading is disabled.

**Separate history purpose:** `first_party_answer` authorizes immediate
display, not storage in chat history. Responses to either this live REST field
query or pre-existing `records.inspect` natural field queries are NOT
automatically appended to `ask_aera_messages`, including the corresponding
user text. The existing model-history filter also excludes source-kind
answers. The audited business-access event records only tool/status/row count,
never provider values or granted field names. Every Ask HTTP chat response
explicitly sets `Cache-Control: no-store, private` to prevent caching of
sensitive first-party provider fields by browser or intermediary.

Synthetic pure/HTTP regression fixtures added for parser safety, answer
redaction, role/tenant/session downgrade, no model execution, truthful 403/429,
history non-persistence and disabled-state behavior. **These fixtures are not
executed exact-SHA Vitest, TypeScript build, PostgreSQL migration/provider E2E
or security/legal acceptance.** Native-only providers and richer read modes
remain explicitly unimplemented under #402, which stays OPEN. No release,
client changes or VPS operations in this phase.

## External model boundary

Automatic fact enrichment for Cloud.ru supplies only labelled KPI metrics,
optionally coarsened visit/page-view totals when both analytics and integrations
permissions are present, and coarse source counts. It does not inject customer/
deal names, individual connection labels/IDs, UTM free text, archived records or
provider tokens. **The user-written question and permitted same-session chat
history are still transmitted to the model** as part of the existing Ask service;
this phase does not claim they contain no personal information or establish new
lawful bases for processing. Existing current-main direct source-coverage
diagnostics remain subject to their original dual permission gate and are
**not replaced**.

## Post-merge security boundary (#403 follow-up, 2026-11-09)

Recognized (metric, insight, changes, brief) responses may include sensitive
first-party business text, so they are returned directly by Core and are not
sent to Cloud.ru for a second prose rewrite. Later model-bound history accepts
only prior free-form `open` question/answer pairs; it excludes generated
recognized reports, source/grant metadata and product-ranking answers.
Both the pre-model and post-model paths recheck the current session,
workspace role and entitlement. Revocation must fail closed even if an LLM
request or data read is in flight or the model provider fails.

These restrictions do not imply that a user's own typed question or prior
free-form conversation is free from personal data. Use of new source fields,
archive rows and delegated provider records for AI still needs specific
purpose, field and legal acceptance rather than a feature flag alone.

## Deliberately deferred

The legacy 90-commit #403 branch predates Work→CRM recovery #459/#470/#472
and updated source coverage. Its encrypted sample and archive endpoints are
NOT transplanted as part of phase 0. The pure product-unit reducer landed in
#473 without provider IO. Do NOT enable archived retail projection, per-resource
provider reads, model disclosure, or external writes based on this ADR.
A full provider first-read and paging/returns reconciliation, per-data-purpose
lawful consent and privacy/DPA acceptance, PostgreSQL revoke/role-change tests,
exact-SHA API typecheck/build and signed operational release gates are still
mandatory. Unverified results must never become asserted sales rankings.

Website, Desktop and Mobile require their own PRs and UX contracts. Deployment
is separate and requires owner authorization. GitHub CI is not a gate.

## Decision: cabinet data in model answers (2026-11-11)

The product owner decided (project thread «Дать Ask AERA доступ ко всем данным», 2026-11-11)
that Ask AERA may send the workspace's own data to the AI model to answer free-form
questions: MoySklad catalog, prices, stock, per-item sales and returns, and deals, clients,
orders and payments from every connected integration, with names and amounts. This extends
the 2026-11-05 decision on counterparty names (ADR-022). The model provider stays the Russian
processor already named in the privacy policy.

What stays enforced:

- Record-level facts are built only for a member whose role has `records.read`,
  `analytics.read` and `integrations.read`, i.e. who can already see these records in the
  cabinet. Other members get the aggregate metrics only.
- Facts are computed by Core from stored data and bounded (top lists, matches for the words of
  the question); the model only quotes them. Expected, unconfirmed and paid money stay separate.
- MoySklad facts are read through `DrizzleMoyskladReadStore.openCollectionForAsk` /
  `openPositionsForAsk`, which open only collections in the owner's current archive grant and
  recheck the grant after the read. A collection that is not granted is named as unavailable,
  never shown as zero. Sales are shipments (`demand`) plus retail receipts (`retaildemand`);
  customer orders are not counted as sales.
- Grant/coverage questions, external write requests, identity questions and bound
  insight/metric answers keep their deterministic, model-free paths.
- The per-collection native field grants (`moysklad.native_inspect`, `records.inspect`) are
  no longer needed for ordinary chat answers; they remain for the explicit tool API.
