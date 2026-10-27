# Automation runtime

Workflows, enrollments, runs and steps live in `automation_*` tables and are driven by
`AutomationService` (`packages/db/src/automation-service.ts`). Routes: `apps/api/src/automation.ts`.

## Tasks

The Work subsystem (`work_tasks`, `/v1/workspaces/:id/tasks`) is the only task authority.

- `create_task` commits a Work task with `origin: "workflow"` inside the automation lock
  transaction. Provenance is stored as Work links from the task to `lead:<leadId>`,
  `workflow:<workflowId>` and `workflow_run:<runId>`, an activity whose `correlationId` is the
  run correlation id (or the run id), and a `work_task_created` audit row with workflow, run and
  action ids. Actor and `createdBy` are `system:automation`.
- The Work idempotency key is `automation:<action type>:<runId>:<actionId>`. A retried enroll,
  resume, scheduler pass or `POST /runs/:id/retry` replays the original task; it never adds one.
  The key contains `:`, which the public Work API rejects, so a client cannot pre-claim it.
- `complete_task` completes the canonical Work task by id. Unknown ids and ids from another
  workspace fail the step with `TASK_NOT_FOUND`; an already completed task stays as is.
- The owner is the action `assigneeId`, else the lead assignee, and only when that user is an
  active member. Otherwise the task is unassigned.
- The step records `outputRef: "task:<workTaskId>"`.
- A user cannot create a task with `origin: "workflow"` through the Work API.
- `GET /automation/tasks` is a compatibility view over Work tasks with `origin = workflow`
  (`workTaskId`, `leadId`, `workflowId`, `runId`, `status` `open|done|cancelled`, `legacy`).
  New clients read `/tasks?entityType=lead&entityId=<leadId>`.

Migration `0044_automation_tasks_work.sql` copied every `automation_tasks` row into `work_tasks`
with the same id, `origin = workflow`, `created_by = system:automation-legacy` and a
`legacy_automation_task` link. Lead and run links are copied when recorded; the workflow link is
added only when the run still exists. `automation_tasks` is kept and no longer written.

- Provenance links (`lead`, `workflow`, `workflow_run`, `legacy_automation_task`) are system
  links. `PATCH /tasks/:id` with `associations` replaces only client associations
  (`contact`, `company`, `deal`, `catalog`, `source`, `task`, `note`); system links are kept, and a
  client that sends a system link type gets `400 VALIDATION_FAILED` (`field: associations`).

## Resume scheduler

Waiting runs (`delay`, time windows, interrupted runs) are resumed by an in-process scheduler
started in the PostgreSQL bootstrap (`apps/api/src/automation-scheduler.ts`). The queue is the
`automation_runs` table itself (`status = 'waiting'`, `resume_at`), so nothing is held in memory
and a restarted or redeployed process picks up every run the previous one scheduled.

- Every 30 s (first pass 2 s after start) the scheduler asks for at most 50 workspaces with a due
  run of an enabled workflow and enabled automation settings (partial index
  `automation_runs_due_idx`), oldest due run first.
- Runs of a disabled workflow are not due for the scheduler or for `POST /automation/resume`;
  they stay `waiting` and continue once the workflow is enabled again.
- Inactive and frozen workspaces are skipped and not re-checked for 5 minutes; their runs stay
  `waiting` and resume once the workspace is active again. A workspace that throws is logged and
  does not stop the pass.
- Each run executes in its own transaction under `pg_try_advisory_xact_lock(hashtext(workspace))`.
  If another replica or a manual `POST /automation/resume` holds the lock, the workspace is left
  for the next pass (`busy`). The lock ends with the transaction or the connection, so a crashed
  replica never leaves a stale lease. Before executing, the run is re-read: only a still
  `waiting`, due run of an enabled workflow is executed, so two replicas never run it twice.
- A run whose execution throws is rolled back, `resume_attempts` is incremented,
  `last_resume_error` stores a single-line message (≤300 chars) and `resume_at` moves by
  60 s · 2^(attempts−1). After 5 attempts the run fails with `RESUME_RETRY_EXHAUSTED`.
- Runs with `origin = 'ai'` are never executed unattended: they fail with
  `UNATTENDED_ORIGIN_REFUSED` and an `automation_origin_refused` audit row.
- Resumed runs write `run_recorded` audit rows (`resumed: true, unattended: true`) with actor
  `system:automation-scheduler`. Logs are single-line JSON (`automation.resume.*`) without
  payloads or secrets.
- Side effects are at-least-once across a crash: Work tasks and email outbox rows are idempotent
  by key and roll back with the run transaction, but an outgoing webhook already delivered before
  a rollback is sent again on the retry.
- Run DTOs expose `resumeAttempts` and `lastResumeError`. Migration
  `0045_automation_resume_scheduler.sql` adds both columns (`default 0` / nullable) and the
  partial index; it is additive and safe for a rolling deploy.
- Shutdown (`close()`) stops the timer and waits for the pass in flight.

## Email and preview

- `send_email` requires `subject` (≤200) and `body` (≤8000); a workflow without either is
  rejected with `400 VALIDATION_FAILED` (`definition.…subject|body: REQUIRED`).
- The instance has an email transport when `config.email` is set
  (`AutomationServiceOptions.emailDelivery`). Without it `send_email` fails the run with
  `AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED` and nothing is queued. A lead without an email
  address fails with `AUTOMATION_EMAIL_RECIPIENT_MISSING`, also before queueing.
- Otherwise the step becomes `outbox_pending` (no failure reason) with an `email` outbox row in
  `pending` and no attempts. The email sweep sends it and marks it `succeeded` only after the
  provider returns an acceptance id (attempt `accepted:<id>`); any other outcome is `failed` with
  an `AUTOMATION_EMAIL_*` reason. Pending is never reported as delivered.
- `POST /automation/outbox/:id/retry` on an email row works only for `failed` rows and only with a
  configured transport (`409 OUTBOX_NOT_RETRYABLE` / `409 AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED`),
  so an accepted email is never sent twice. The retry appends a `requeued` attempt.
- `POST /automation/workflows/:id/preview` returns `dryRun: true` and `sideEffects: "none"`: no
  run, step, outbox, lead, task or audit row is written and nothing is sent. Each planned step
  carries `effect` (`execute`, `wait`, `outbox_pending`, `blocked`, `unsupported`) and the
  `reason` the real run would fail with, using the same rules as the run (transport, recipient,
  confirmation, unpersisted records).
- `send_message` is not deliverable yet; see the action schema section.

## Runtime API

- `GET /automation/runs` filters: `workflowId`, `status` (`waiting|succeeded|failed`), `origin`
  (`user|workflow|integration|system|ai`), `subjectId`; an invalid value is
  `400 VALIDATION_FAILED`. Items add `workflowName` (null when the workflow is gone) and
  `subject {type, id, name, email, state}` where `state` is `active`, `deleted` or `missing`.
  Names and leads are read in one query each per page.
- `GET /automation/runs/:id` adds `steps`, `deliveries` (outbox rows of the run) and
  `controls {retry, retryBlockedBy, resumeDue, workflowEnabled}`. `retry` is `available`,
  `confirm_required` (destructive step, or `AUTOMATION_EMAIL_DELIVERY_UNCERTAIN` where the provider
  may already have accepted the email) or `unavailable` with `retryBlockedBy` (`RUN_NOT_FAILED`,
  `UNATTENDED_ORIGIN_REFUSED`, `WORKFLOW_NOT_FOUND`, `RETRY_EXHAUSTED`). `POST /runs/:id/retry`
  enforces the same rules: a confirm-required retry without `confirm: true` is
  `409 CONFIRM_REQUIRED`. `resumeDue` means `POST /automation/resume` would execute it now; the
  scheduler does so on its own.
- `GET /automation/outbox` filters: `status`, `kind`, `runId`. Each item has `stepId`, `subject`
  (email), `recipient` (webhook URL, or the address once an email was accepted), `acceptanceId`
  and `acceptedAt` (from the provider), `providerError` (last error of a failed row),
  `lastStatusCode`, `lastAttemptAt`, `attemptCount`, `nextAttemptAt` (always null: there is no
  automatic retry) and `retryable`. `delivered` stays false: Core never observes delivery to a
  person, only provider acceptance.
- `POST /automation/outbox/:id/retry` is refused with `409` and the same reason `retryable`
  reflects: `OUTBOX_NOT_RETRYABLE` (already succeeded, or an email not in `failed`),
  `AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED`, `RETRY_EXHAUSTED` (webhook, 5 attempts),
  `MESSAGE_CHANNEL_UNAVAILABLE`. Requeueing a failed email reopens its step as `outbox_pending` and
  the run as `succeeded` when the email was the only reason it failed; when other steps did not
  finish it is `409 RUN_RETRY_REQUIRED` and the run must be retried instead.
- Migration `0046_automation_runtime_indexes.sql` adds `automation_runs_subject_idx` and
  `automation_outbox_run_idx` (additive).

## Action schema

`GET /automation/action-schema` (`workspace.read`) is the editor contract, built in
`packages/domain/src/automation-schema.ts` next to the parser; a test keeps both in agreement.

- `actions[]`: `type`, `fields[]` (`name`, `kind`, `required`, `maxLength`, `min`, `max`,
  `values`, `supportedValues`, `whenMode` for `delay`), `destructive`, `confirm` (run must be
  started with `confirm: true`), `supported`, `unsupportedReason`, `maturity`
  (`production|unavailable`), `requires` (`email_transport`, `lead_email`,
  `public_https_endpoint`, `message_channel`, `persisted_record`) and `effect`
  (`execute|wait|queue_delivery|call_webhook`).
- `supported` is the same decision the preview and the run make. Unsupported actions still save
  (existing workflows keep loading) but the step fails with `unsupportedReason`:
  `RECORD_NOT_PERSISTED` for deal actions, `AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED` for
  `send_email` without a transport, `MESSAGE_CHANNEL_UNAVAILABLE` for `send_message`.
  `edit_record_field`, `edit_tags` and `change_owner` work only with `record: "lead"`
  (`supportedValues`).
- `triggers[]`: `startsBy: "form"` for `form_submitted` and `inbound_received` (a form bound to
  the workflow starts it); every other trigger type starts only through the enroll API or a
  routing rule. `recurring` is not scheduled.
- `send_message` has no canonical channel, verified recipient or transport, so a run fails the
  step with `MESSAGE_CHANNEL_UNAVAILABLE` and queues nothing. Migration
  `0047_automation_message_unavailable.sql` marks old `pending`/`retrying` message rows `failed`
  with an appended `channel_unavailable` attempt, and fails the step and run of finished runs;
  waiting runs are left to continue.
