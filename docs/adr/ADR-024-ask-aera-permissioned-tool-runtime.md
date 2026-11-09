# ADR-024 — ASK AERA server-owned, permissioned read tools

Status: **Phase 0 scoped for code merge; expanded archive / LLM use NOT ACCEPTED**
Date: 2026-11-09
Owner: AERA-Core only. Related: #402, #401, #368, original #403.

## Current-main decision

A new allowlisted, read-only HTTP surface exposes exactly three typed tools:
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
