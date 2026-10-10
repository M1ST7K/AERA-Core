# ADR-015: First named connector — amoCRM

- Status: Accepted
- Date: 2026-10-08

## Context

ADR-013 let any system with an HTTP API be connected through a user-described REST mapping.
That path needs field mapping work the primary buyer (an owner or sales lead without an analyst)
cannot do alone. amoCRM is one of the two CRMs most small Russian sales teams already use, so a
native connector removes the largest onboarding barrier. ADR-013 kept named connectors as future
work that must not be faked; this ADR makes the first one real.

## Decision

- `@aera/connector-amocrm` (key `amocrm`) follows the connector SDK and passes the contract
  testkit. Core packages stay provider-neutral; the provider name appears only in the connector,
  the runtime registry and the onboarding route.
- **Auth v1: long-lived token of a private amoCRM integration** (`static_token`, field
  `accessToken`). It needs no OAuth redirect or refresh storage. The token is a JWT; AERA reads
  its `exp` claim to report `AUTH_EXPIRED` without a provider call and treats a 401 for an
  unexpired token as `AUTH_REVOKED`. OAuth consent with refresh was added by ADR-017.
- **Egress:** the host is `https://{subdomain}.{amocrm.ru|amocrm.com|kommo.com}` (`amocrm.com` added by ADR-017). The subdomain is validated
  and the zone is a fixed list, so the user never supplies a URL. Redirects are refused, responses
  are size- and time-bounded.
- **Data:** users → `staff_member`, contacts → `customer` (pseudonymous label, no names, phones
  or e-mails), deals ("leads" in amoCRM) → `opportunity` with `expectedValue` in the account
  currency and relations to the main contact and the responsible manager. Payloads are minimized
  before they reach the platform.
- **Statuses:** native status is `{pipeline_id}:{status_id}`. The starting mapping marks the
  system statuses 142 → `completed`, 143 → `lost`, the unsorted stage → `created` and every other
  stage → `qualified`. The user can override any stage at activation; the profile is versioned as
  usual.
- **Revenue semantics (ADR-008):** a won deal is a completed outcome with an expected value, not
  verified paid revenue. amoCRM has no confirmed-payment record, so verified revenue stays
  unavailable until a payment-capable source is connected.
- **Sync:** polling only. Contacts and deals are read with `filter[updated_at][from]` and an
  `updated_at` watermark that remembers ids at the boundary second; users are re-read on full
  scans and reconciliation. amoCRM webhooks are unsigned, so they are not accepted in v1.

## Consequences

- An amoCRM account connects with an address and a token, without field mapping.
- Deal-stage history and tasks are not part of the canonical model yet; operational signals that
  need them (stalled deals, deals without a task) require a separate canonical-gap ADR.
- The desktop wizard for this route is follow-up work; the API route is the source of truth.
