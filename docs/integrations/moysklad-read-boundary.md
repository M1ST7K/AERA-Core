# МойСклад — evidence-first read coverage and API boundary

Status: Core-only implementation draft, 2026-11-06. Canonical scope: [Core TZ #368](https://github.com/M1ST7K/AERA-Core/issues/368).

## Two deliberately separate data planes

1. **Existing normalized analytics sync** in `packages/connector-presets/src/ru.ts`. Previously five categories (customer orders, incoming payment, POS receipts/returns, counterparties). Proposed branch adds product/variant/service/bundle/store identities, with honest per-resource `access_denied`; it does **not** transform expense or stock movements into paid revenue. Existing customers have persisted five-resource configurations and **do not get an automatic scope or configuration replacement**.
2. **Owner/manager-authorized read-on-demand** in `apps/api/src/sources.ts` using the same encrypted vault token. Fixed allowlist in `apps/api/src/moysklad-read.ts` covers catalog, counterparties, organizations, projects, procurement, invoices, outgoing payments, inventory movement and a stock report (34 named routes). Reads may be refused by the provider 403; that is reported as `permission_denied`, not an empty dataset. These records are **not yet persisted** to a full-fidelity read store or exposed to the general Ask AERA semantic layer. Returning a page is **not** full-import acceptance. Never log or export the token.

## API (proposed, not deployed)

- `GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/collections` — fixed safe catalog keys, no provider call.
- `GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/read/:collection?limit=50&offset=0` — a single provider page with `state`, `rows`, `reportedTotal`, `nextOffset`, `importedIntoCanonicalAnalytics:false`.
- `GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/read/:collection/:documentId/positions?limit=50&offset=0` — fixed document types and strict UUIDs.
- Endpoints require **authenticated `integrations.manage`** in the correct workspace and the existing MoySklad template + exact trusted base URL. Read requests are bounded (up to 100 items), uncached, read-only GET. No arbitrarily supplied path, query or expand; no UI write button.

**Provider claims:** a 200 response on one category establishes accessibility only for that category at that time; 403 means missing read rights; 404/unsupported and schema errors must be audited. Raw response may include PII and commercial confidences: do not expose via LLM, public MCP, analytics or broad read permissions by default. Existing owner/manager ability to inspect credentials does not imply third-party publication consent. Legal/retention review required before persistent full-fidelity store.

## Next acceptance gates (OPEN)

- Fix and executable-test every provider shape and pagination against an authorized real token, **without printing token or customer records in CI**; metadata/report endpoints differ from entity pages.
- Complete tenant-isolated full-fidelity store (schema, encryption/retention/data minimization) and restartable 100%-coverage incremental+historic sync with counts/lag/errors per category. Distinguish provider total count from persisted and normalized counts. Full history beyond 10k must not silently truncate.
- Document line item paging, extra fields, VAT/discounts, cost/stock/reserve, relations, write-protected changes, rate-limit backoff and all unsupported API categories.
- Reconcile financial metrics (no double count of `retaildemand` + `cashin` or other document duplicates) before enabling new categories in canonical analytics.
- No production deployment without **closed Core TZ #368** and independent release/rollback acceptance. No Website/Desktop/Mobile changes in Core PR.

## Live metadata-only coverage probe (Core-only; not deployed)

- `GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/coverage/:collection` performs a **single GET with limit=1** using the existing vault token, requiring `integrations.manage`. It never exposes the fetched customer record in its response.
- `state=available|empty|available_unverified|permission_denied|unsupported_or_invalid` describes one read attempt, NOT historical completeness. `reportedTotal` is the provider-advertised count if supplied; `storedCount:null`, `coveragePercent:null` and `complete:false` are intentional until a durable per-resource store/reconciliation exists. 429 remains HTTP 429; network/5xx are errors, never zeros.
- The allowlist now includes retail drawers/store, invoice-factures, commissions, internal orders, advance payments and processing orders. Payroll, employees, personal tasks and attachments are excluded until separate workspace privacy authorization.
- This does **not** upgrade existing five-resource connections, import history or execute CRM writes; Core #368 and exact-SHA/livedata acceptance remain open.

## Encrypted full-read store foundation (Core PR #372; not live)

- Migration `0077_moysklad_encrypted_read_store` adds `moysklad_read_consents` (owner-attested, 30-day maximum scoped grant), AES-256-GCM ciphertext-only per provider document/position and per-collection durable offset checkpoints. Encryption derives a domain-separated data key from the existing stable KMS credential key, binds workspace+connection+collection+provider record ID as authenticated associated data. All provider payloads remain separate from canonical revenue metrics.
- `DrizzleMoyskladReadStore.commitPage` saves the encrypted row page and the cursor in a single Postgres transaction under consent+checkpoint row locks; stale repeated pages cannot advance state. Provider total changes block further advancement; even an exhausted page is `page_exhausted_unverified`, **never claimed 100% complete**.
- Revocation deletes stored documents and progress; `purgeExpired` is provided but a production scheduler, signed opt-in UX and retention legal acceptance are still MISSING. The store is **not yet wired** to an automatic worker, standard Ask AERA, existing 5-category canonical mappings, or Website. The separately gated owner-only manual single-page REST intake described below is available in a Core-only branch but disabled by default in production. Its migration and PGlite tests are unexecuted in observed CI.
- Before enabling: verify collection privacy scopes, owner consent, live per-resource GET and item-position pagination, reconciliation under concurrent provider changes, managed key rotation, scheduled expiry purge, reliable worker backoff and reset/reconciliation. Core #368 remains OPEN. No production deploy.

## Feature-gated encrypted archive, manual page steps (Core-only; not deployed)

Configuration: `AERA_MOYSKLAD_ARCHIVE_ENABLED` **defaults OFF**. Do NOT enable before Core #368 release gates close, production migration 0077 and legal/PII/retention acceptance. Only an authenticated **workspace owner** with `integrations.manage` can access the following Core API endpoints; they reject non-MoySklad sources and use the existing vault token without revealing it.

- `POST /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/archive/consent`, JSON `{"confirmation":"I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE","collections":["product","customerorder"],"retentionDays":7}`. Collection names must be explicitly selected from the fixed allowlist. This server-side, independent owner consent resets and purges all prior archive records/cursors, starts a 1–30 day TTL and **does not** modify another CRM.
- `POST /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/archive/step/:collection` fetches at most 100 source records in id order per call, **after** verifying active consent, stores AES-GCM encrypted payloads with an atomic cursor, and returns only counts/status. Never returns PII or claims completeness. Existing canonical analytics remain unchanged.
- `GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/archive/coverage/:collection` returns archive counters and honest `complete:false`. `DELETE .../archive/consent` revokes permission and purges the workspace/connection archive immediately.

**Unfinished:** automatic worker scheduling, consent UI, true count/source reconciliation and snapshot consistency under concurrent edits, full line-position paging per document, special report shapes without `id`, TTL scheduler, live provider auth/403/429 tests, PII minimization/retention legal signoff, exact-SHA typecheck/migration/rollback/production acceptance. The API is a manual *single-page* operation, not a full import or a feature that should be advertised as "all MoySklad data". Before activating, confirm product owner permissions and any active workspace freeze; never enable on trial or unrelated workspaces by default.

### Document-position pages (explicitly scoped)
`POST /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/archive/step/:collection/:documentId/positions`
fetches one page of up to 100 supported document positions after owner auth + active
consent to **the parent document collection**. Only allowlisted position-capable types
and UUID document IDs are accepted; source rows are AES-GCM encrypted under a distinct
`positions:collection:UUID` storage key. Each document/position set has its own
transactional cursor and reports `complete:false` until source reconciliation.
No external write actions or automatic position discovery are added by this endpoint.

## Production archive expiry scheduler (Core only; not deployed)

The production `apps/worker` runs an immediate encrypted MoySklad archive retention sweep, repeating each minute **even when the archive intake feature flag is OFF**. A disabled feature must not retain existing PII past consent expiry. The cleanup has no external provider calls or vault token retrieval and uses transactionally revalidated consent row locks (Core #378) to avoid purging a concurrently renewed consent. This does not replace provider snapshot reconciliation, legal/PII signoff or an executable migration/CI acceptance. Do not deploy until Core #368 release gates close.

## Live employee-context read-permission hints (Core-only, no production claim)

The manager-authenticated `GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/permissions` retrieves **only via GET** the linked token's MoySklad `/context/employee` permission summary. The response contains **only** the 45 allowlisted collection names and coarsened `all|restricted|denied|unknown` views, no employee email/name/phone/UID, and no write privileges. CamelCase provider permission keys normalize to lowercase resource names. Unknown means neither denied nor verified; `providerGetVerified:false` and `complete:false` always. Provider 403/429 fail visibly, never fake an empty/full import.

Reference: official MoySklad JSON API 1.2 employee-context permissions docs: https://dev.moysklad.ru/doc/api/remap/1.2/ . This GET is **not** a substitute for actual live individual collection probes or archive source-vs-stored reconciliation. Release blocked until Core #368 passes legal/PII, migration, test and live-vault-token acceptance.

## Opt-in automatic encrypted archive worker (Core-only, NOT released)

`AERA_MOYSKLAD_ARCHIVE_AUTOSYNC_ENABLED=true` opts the **production worker only** into a bounded auto-fetch (maximum four 100-record pages per 30-second tick) of **already owner-consented** permitted categories. Defaults OFF; the independent API consent gate also remains OFF unless explicitly configured. The worker lists only active per-connection grants; checks commercial freeze/pause, exact MoySklad account/REST template, collection allowlist and current consent before vault access; rechecks consent at DB commit with a post-GET timestamp. The database CAS prevents duplicate page commits, resume offsets survive worker restarts, and errors/403/429 enter temporary source cooldown without logging data. Never writes to an external provider or canonical financial tables.

Report-style rows without stable `id`, automatic nested positions, missing-permission audit, stable snapshot/reconciliation, durable provider-error states and live token/PII/regulatory acceptance remain **open** under #368. Source exhaustion is `page_exhausted_unverified` (never declared 100%). This flag MUST NOT be enabled in production before closed release TZ, exact-SHA executable test/build/migration checks and user-approved retention/collection scope.

### Provider permission-name fidelity

Official MoySklad JSON API 1.2 `/context/employee` uses permission names that
**do not necessarily match entity endpoints**: `good` represents product/service,
`myCompany` represents organizations, and `stock` is a special report permission.
The safe parser recognizes only `ALL` and the documented constrained scopes
`OWN`, `OWN_SHARED`, `OWN_GROUP`, `OWN_GROUP_SHARED`;
an unexpected scope or conflicting direct/alias values is `unknown`, not a claim
of access. Non-mapped resource types are also `unknown` until an actual GET.
All these statuses remain **hints**, never permission to read PII outside owner scope,
never proof of a complete import, and never consent to external CRM writes.

## Automatic nested positions after owner-scoped document backfill (Core-only)

For supported document types and valid provider UUIDs, the encrypted archive's
transactional `commitPage` creates `positions:<document-type>:<document-uuid>`
pending checkpoints **atomically** with the parent document. The bounded worker
drains those already-discovered position checkpoints **ahead of other still-pending
base collections** via a fixed GET-only allowlist. This prevents a different base
resource with repeated 403/429 responses from starving valid document line items;
once the finite nested backlog is drained, base paging resumes. The nested scope inherits the parent owner's current
consent, TTL, post-GET recheck and encrypted storage. Revocation purges nested
records and cursors together. Unknown/unsupported document IDs are never
requested. Full coverage remains `complete:false` until independent source
snapshot reconciliation and live token acceptance; no external CRM writes.


## Owner-consented stock/all report identity adapter (Core-only)

The fixed read-only `/report/stock/all` report is now supported by the bounded
archive page reader for consented `stock` scope. Unlike entity collections,
its rows may omit top-level `id`. A report row gets a durable, non-PII key
**only** from its documented `assortmentId` UUID or from a validated same-origin
`meta.href` to a fixed product/service/variant/bundle UUID; any arbitrary,
off-origin, malformed or duplicate identity fails closed rather than silently
dropping data. The original report values are encrypted and isolated from
canonical revenue; no unsupported `order` filter is sent. Stock levels change
over time, so total/count equality is not a consistent snapshot guarantee.
Provider right checks, historical reconciliation and full live acceptance
remain open under Core #368.

## Live source-count reconciliation (metadata-only, feature gated OFF)

`GET /v1/workspaces/:workspaceId/connections/:connectionId/moysklad/archive/reconcile/:collection`
is owner-authenticated, requires **already active per-category archive consent** and
does only one provider GET with `limit=1`. It compares live provider
`meta.size` with durable encrypted `storedCount`, `fetchedCount` and
`archivedReportedTotal`. It returns counts, delta and `state` only; source
record bodies and vault secrets never leave Core. On provider 403 the state is
`permission_denied` and count is **null**, not zero; 429 and provider errors
remain visible. A matching count is `count_match_unverified`: `complete:false`
and `sourceSnapshotGuaranteed:false` are mandatory because concurrent
creations/deletions and same-count edits are invisible to this metadata probe.
This endpoint is **not** a claim of "all data"; verified complete snapshots,
legal retention and live token/scope acceptance remain required for #368.
