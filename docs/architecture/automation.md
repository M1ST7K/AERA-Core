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
