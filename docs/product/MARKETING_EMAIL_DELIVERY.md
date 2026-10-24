# Marketing email authority contract (2026-10-24)

Core owns recipient identity and acceptance. Website may choose canonical CRM contact IDs but cannot supply recipient addresses. This contract is separate from Automation lead email and Sales mailbox delivery.

## Audience binding

`POST /v1/workspaces/:workspaceId/customer-lifecycle/resources/:resourceId/audience` accepts `{ "type": "crm_contacts", "contactIds": ["ct_..."] }` for a `marketing_email`, `email_variant` or `campaign`. Owner/admin message permission is required. Core verifies every contact is an active canonical CRM contact in that workspace. The explicit set contains 1–100 IDs; duplicates are removed.

No audience is inferred from `parentId`, campaign nesting, segment attributes or `LifecycleSubject.attributes.email`. Segment-to-CRM identity mapping and campaign inheritance need separate typed contracts before they can select recipients. A campaign binding does not implicitly become an email binding.

## Frozen enqueue

The existing SEND-confirmed action requires an explicit binding on the exact email resource. Core resolves `crm_contacts.email` once and atomically persists the effect and one recipient row per intended contact. The resource name is the subject; its body is the message. Unresolved template tokens fail closed. Missing canonical email produces an explicit failed recipient, not an invented address or silently reduced audience.

The ledger stores workspace/effect/resource/contact identity, frozen recipient/subject/body, queued/retrying/accepted/failed/uncertain status, provider acceptance ID, attempts/error and timestamps. Its primary key is `(workspace_id, effect_id, contact_id)`. Audience edits after enqueue cannot change this snapshot. Concurrent replays return the winning effect; reuse of a key for different action/resource intent returns 409.

## Acceptance and reads

`GET /v1/workspaces/:workspaceId/customer-lifecycle/effects/:effectId/recipients` requires owner/admin message permission and returns aggregate counts and per-contact status/error/acceptance evidence. It does not return recipient addresses or message bodies.

An aggregate is accepted and `sent=true` only when every intended contact has accepted status and a nonempty provider acceptance ID. Partial acceptance is `partial`, with individual errors preserved. Queued, failed, uncertain and empty legacy effects never claim sent. Provider acceptance is not inbox delivery.

## Rollout boundary

This first change introduces the contract, persistence and reads. It does not introduce a dispatcher, provider acceptance endpoint, background sweep or automatic retry. Existing queue rows are not backfilled and no historical email can begin sending because of this migration. No SMS/social/ads action is routed through email.

A subsequent Core change must implement the authorized sender transport, per-recipient claim/fencing, explicit retry and stale in-flight uncertainty. A separate Website PR must add canonical audience selection and visible recipient/partial states. Until those changes pass real acceptance, Marketing outbound delivery remains incomplete.

Migration 0044 is additive and verified on a fresh migration chain. The current repository's Drizzle snapshots contain a pre-existing parent collision (0032/0033/0034/0036), so `db:generate` cannot emit a valid new diff; the SQL is hand-reviewed without rewriting historical snapshots.
