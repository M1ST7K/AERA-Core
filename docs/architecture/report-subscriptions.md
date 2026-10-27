# Report subscriptions

A user subscribes to a saved slice and receives it on a schedule. Code:
`packages/domain/src/report-subscriptions.ts` (schedule, validation, limits),
`packages/db/src/report-subscription-store.ts` (memory and PostgreSQL store),
`apps/api/src/report-subscriptions.ts` (slice resolver, renderer, sweep, routes). Migration
`0049_report_subscriptions.sql`.

## Model

`report_subscriptions`: `workspace_id`, `owner_user_id`, `name`, `slice_type`
(`analytics_view` | `saved_dataset` | `native_saved_view`), `slice_id`, `frequency`
(`daily` | `weekly` | `monthly`), `local_time` (`HH:MM`), `timezone` (IANA), `weekday` (ISO
1–7, weekly only), `day_of_month` (1–31, monthly only), `delivery_channel` (`telegram`),
`recipient_user_id`, `enabled`, `status` (`active` | `invalid`), `invalid_reason`,
`next_run_at`, `last_scheduled_slot`, `last_successful_delivery_at`, `last_failure_at`,
`last_error`, timestamps.

The recipient is an AERA user, never a chat id. Delivery goes to the Telegram account that user
linked; without a linked account the subscription cannot be created (`RECIPIENT_NOT_LINKED`) and
a later unlink fails the delivery with the same code. Email is not a channel yet.

`report_deliveries`: one row per `(subscription_id, slot)` (unique), `status`
(`pending` → `claimed` → `sending` → `sent` | `failed` | `skipped`), `attempts`,
`next_attempt_at`, `lease_owner`, `lease_expires_at`, `provider_message_id`, `error_code`.

## Schedule

`nextReportSlot(schedule, after)` returns the first slot strictly after `after` in the
subscription zone. A local time that does not exist (spring DST gap) moves forward by the gap; a
repeated local time (autumn) uses its first occurrence. Monthly on 29–31 uses the last day of a
shorter month. After downtime only the latest missed slot is sent (`latestDueSlot`), never a
burst. Changing the schedule or zone recomputes `next_run_at` from now.

## Delivery guarantees

- A slot is scheduled at most once: `scheduleSlot` moves `next_run_at` only if it still equals
  the value the sweep read, and the delivery insert is `ON CONFLICT DO NOTHING` on the unique key.
  Several replicas and restarts produce one delivery per slot.
- Deliveries are claimed with `FOR UPDATE SKIP LOCKED` under a 5-minute lease; `attempts` grows
  on claim. A claim whose worker died before sending is claimed again after the lease.
- `sending` is written before the Bot API call. A `sending` row whose lease expired is closed as
  `DELIVERY_OUTCOME_UNKNOWN` and not resent: Telegram may already have the message.
- Network errors, 429 and 5xx are retried after 1, 5, 15 and 60 minutes, at most 5 attempts
  (`RETRY_EXHAUSTED`). A timeout is `DELIVERY_OUTCOME_UNKNOWN`; other 4xx are `PROVIDER_REJECTED`.
- Before sending, the sweep re-checks: subscription enabled, workspace active and not frozen,
  owner and recipient active members with the slice permission, recipient user not disabled.
  Otherwise the delivery is `skipped` with the reason.
- A slice that was deleted, became personal to someone else or is unsupported marks the
  subscription `invalid` with `next_run_at = null`. Nothing else is sent in its place; editing the
  subscription to a valid slice reactivates it.

## Content

Subscription name, workspace and slice name, the period `[slot − N days, slot)` and the
comparison period in the subscription zone (N = the view period, or 1/7/30 days by frequency,
capped by the history entitlement), each metric with its change, data freshness, the sources
behind the numbers and the slice limitations. An unknown metric is `—` with its reason. A CRM
saved list reports the record count (up to 2000) and states that no comparison exists. Text is
capped at 3500 characters.

## Limits

20 subscriptions per workspace, 10 per owner, 50 sent reports per workspace per 24 h
(`DAILY_LIMIT_REACHED`), 10 deliveries per sweep. The scheduler runs every minute in the API
process (production only).

## API

All under `/v1/workspaces/:workspaceId`, Bearer token.

| Method | Path                        | Permission                     |
| ------ | --------------------------- | ------------------------------ |
| GET    | `/report-subscriptions`     | `reports.read`                 |
| GET    | `/report-slices`            | `reports.read`                 |
| POST   | `/report-subscriptions`     | `reports.subscriptions.manage` |
| GET    | `/report-subscriptions/:id` | `reports.read`                 |
| PATCH  | `/report-subscriptions/:id` | `reports.subscriptions.manage` |
| DELETE | `/report-subscriptions/:id` | `reports.subscriptions.manage` |

A subscription is visible to its owner, its recipient and members with `members.manage`; only
the owner and managers edit it. Choosing another member as recipient requires `members.manage`.
Contracts: `ReportSubscriptionDto`, `ReportSubscriptionsDto`, `ReportSubscriptionDetailDto`,
`CreateReportSubscriptionDto`, `UpdateReportSubscriptionDto`, `ReportSlicesDto` in
`@aera/contracts`. Errors: `VALIDATION_FAILED` (400), `PERMISSION_DENIED` (403),
`SLICE_DELETED` / `SLICE_FORBIDDEN` (404), `SLICE_UNSUPPORTED`, `RECIPIENT_NOT_MEMBER`,
`RECIPIENT_NOT_LINKED`, `CHANNEL_UNAVAILABLE` (422), `REPORT_SUBSCRIPTION_LIMIT` (409).
Create, update and delete write `report_subscription_*` audit entries.
