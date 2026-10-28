import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import type { Attribution, FormField, FormLayoutItem, WorkflowDefinition } from '@aera/domain'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export type OutboxAttempt = {
  at: string
  outcome: string
  statusCode: number | null
  error: string | null
}

/** Server-side automation entitlement. Absence is not a third state: readers materialize it. */
export const automationSettings = pgTable('automation_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

export const automationForms = pgTable(
  'automation_forms',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    fields: jsonb('fields').$type<FormField[]>().notNull(),
    layout: jsonb('layout').$type<FormLayoutItem[]>().notNull(),
    requestedMap: text('requested_map').notNull(),
    workflowId: text('workflow_id'),
    publicId: text('public_id').notNull(),
    enabled: boolean('enabled').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('automation_forms_public_uq').on(table.publicId),
    index('automation_forms_workspace_idx').on(table.workspaceId, table.createdAt),
    check(
      'automation_forms_map_check',
      sql`${table.requestedMap} in ('lead', 'contact', 'company', 'deal')`,
    ),
  ],
)

export const automationFormSubmissions = pgTable(
  'automation_form_submissions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    formId: text('form_id')
      .notNull()
      .references(() => automationForms.id, { onDelete: 'cascade' }),
    values: jsonb('values').$type<Record<string, string>>().notNull(),
    attribution: jsonb('attribution').$type<Attribution>().notNull(),
    consent: boolean('consent').notNull(),
    leadId: text('lead_id').notNull(),
    duplicate: boolean('duplicate').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (table) => [
    index('automation_form_submissions_form_idx').on(
      table.workspaceId,
      table.formId,
      table.createdAt,
    ),
  ],
)

export const automationLeads = pgTable(
  'automation_leads',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').notNull(),
    sourceName: text('source_name').notNull(),
    status: text('status').notNull(),
    dedupKey: text('dedup_key').notNull(),
    assigneeId: text('assignee_id'),
    email: text('email'),
    phone: text('phone'),
    name: text('name'),
    attribution: jsonb('attribution').$type<Attribution>().notNull(),
    fields: jsonb('fields').$type<Record<string, string>>().notNull(),
    tags: jsonb('tags').$type<string[]>().notNull(),
    stage: text('stage'),
    submissionId: text('submission_id'),
    routingRuleId: text('routing_rule_id'),
    deletedAt: tstz('deleted_at'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('automation_leads_dedup_uq').on(table.workspaceId, table.dedupKey),
    index('automation_leads_queue_idx').on(table.workspaceId, table.status, table.createdAt),
    check(
      'automation_leads_source_check',
      sql`${table.sourceType} in ('form', 'email', 'telephony', 'chat', 'manual')`,
    ),
    check(
      'automation_leads_status_check',
      sql`${table.status} in ('new', 'accepted', 'rejected', 'assigned')`,
    ),
  ],
)

export const automationRoutingRules = pgTable(
  'automation_routing_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull(),
    priority: integer('priority').notNull(),
    sourceType: text('source_type'),
    assigneeId: text('assignee_id'),
    workflowId: text('workflow_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    index('automation_routing_rules_priority_idx').on(table.workspaceId, table.priority),
    check(
      'automation_routing_rules_source_check',
      sql`${table.sourceType} is null or ${table.sourceType} in ('form', 'email', 'telephony', 'chat', 'manual')`,
    ),
  ],
)

export const automationWorkflows = pgTable(
  'automation_workflows',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull(),
    definition: jsonb('definition').$type<WorkflowDefinition>().notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [index('automation_workflows_workspace_idx').on(table.workspaceId, table.createdAt)],
)

export const automationWebhookSecrets = pgTable(
  'automation_webhook_secrets',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => automationWorkflows.id, { onDelete: 'cascade' }),
    actionId: text('action_id').notNull(),
    secret: text('secret').notNull(),
  },
  (table) => [uniqueIndex('automation_webhook_secrets_uq').on(table.workflowId, table.actionId)],
)

export const automationEnrollments = pgTable(
  'automation_enrollments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => automationWorkflows.id, { onDelete: 'cascade' }),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    state: text('state').notNull(),
    origin: text('origin').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    endedAt: tstz('ended_at'),
  },
  (table) => [
    uniqueIndex('automation_enrollments_active_uq')
      .on(table.workspaceId, table.workflowId, table.subjectType, table.subjectId)
      .where(sql`${table.state} = 'enrolled'`),
    index('automation_enrollments_workspace_idx').on(table.workspaceId, table.createdAt),
    check('automation_enrollments_state_check', sql`${table.state} in ('enrolled', 'unenrolled')`),
  ],
)

export const automationEnrollmentEvents = pgTable(
  'automation_enrollment_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    enrollmentId: text('enrollment_id')
      .notNull()
      .references(() => automationEnrollments.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    actorId: text('actor_id').notNull(),
    reason: text('reason'),
    at: tstz('at').notNull(),
  },
  (table) => [
    index('automation_enrollment_events_idx').on(table.workspaceId, table.enrollmentId, table.at),
  ],
)

export const automationRuns = pgTable(
  'automation_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => automationWorkflows.id, { onDelete: 'cascade' }),
    enrollmentId: text('enrollment_id').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    status: text('status').notNull(),
    failureReason: text('failure_reason'),
    origin: text('origin').notNull(),
    confirm: boolean('confirm').notNull(),
    correlationId: text('correlation_id'),
    resumeAt: tstz('resume_at'),
    resumeAttempts: integer('resume_attempts').notNull().default(0),
    lastResumeError: text('last_resume_error'),
    /** The workflow definition the run started with; later edits do not change a running run. */
    definition: jsonb('definition').$type<WorkflowDefinition>(),
    startedAt: tstz('started_at').notNull(),
    finishedAt: tstz('finished_at'),
  },
  (table) => [
    index('automation_runs_workspace_idx').on(table.workspaceId, table.startedAt),
    index('automation_runs_waiting_idx').on(table.workspaceId, table.status, table.resumeAt),
    index('automation_runs_due_idx')
      .on(table.resumeAt)
      .where(sql`${table.status} = 'waiting'`),
    index('automation_runs_subject_idx').on(table.workspaceId, table.subjectId, table.startedAt),
    check(
      'automation_runs_status_check',
      sql`${table.status} in ('waiting', 'succeeded', 'failed', 'cancelled')`,
    ),
  ],
)

export const automationRunSteps = pgTable(
  'automation_run_steps',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => automationRuns.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    actionId: text('action_id').notNull(),
    actionType: text('action_type').notNull(),
    status: text('status').notNull(),
    failureReason: text('failure_reason'),
    retryCount: integer('retry_count').notNull(),
    branchId: text('branch_id'),
    outputRef: text('output_ref'),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
  },
  (table) => [
    uniqueIndex('automation_run_steps_position_uq').on(table.runId, table.position),
    check(
      'automation_run_steps_status_check',
      sql`${table.status} in ('queued', 'succeeded', 'failed', 'waiting', 'outbox_pending', 'skipped')`,
    ),
  ],
)

export const automationTasks = pgTable(
  'automation_tasks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    assigneeId: text('assignee_id'),
    leadId: text('lead_id'),
    status: text('status').notNull(),
    runId: text('run_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    index('automation_tasks_workspace_idx').on(table.workspaceId, table.createdAt),
    check('automation_tasks_status_check', sql`${table.status} in ('open', 'done')`),
  ],
)

export const automationOutbox = pgTable(
  'automation_outbox',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    target: text('target').notNull(),
    bodyHash: text('body_hash').notNull(),
    payload: text('payload').notNull(),
    signed: boolean('signed').notNull(),
    attempts: jsonb('attempts').$type<OutboxAttempt[]>().notNull(),
    runId: text('run_id'),
    stepId: text('step_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    index('automation_outbox_workspace_idx').on(table.workspaceId, table.createdAt),
    index('automation_outbox_run_idx').on(table.runId),
    check('automation_outbox_kind_check', sql`${table.kind} in ('webhook', 'email', 'message')`),
    check(
      'automation_outbox_status_check',
      sql`${table.status} in ('pending', 'retrying', 'succeeded', 'failed')`,
    ),
  ],
)

export const automationIdempotency = pgTable(
  'automation_idempotency',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    response: jsonb('response').$type<Record<string, unknown>>().notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('automation_idempotency_uq').on(table.workspaceId, table.scope, table.key),
  ],
)
