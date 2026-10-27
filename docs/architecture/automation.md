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
