import type { TelephonyRecordingAnalysis } from '@aera/domain'
import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/**
 * Customer sales work, one table per concern. Amounts are integer minor units and null when
 * unknown. Call rows have no recording or transcript columns. A cached idempotency response is
 * text, not a document of mailbox, score, and forecast fields.
 */

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

function workspaceId() {
  return text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' })
}

function salesColumns() {
  return {
    workspaceId: workspaceId(),
    id: text('id').notNull(),
    status: text('status'),
    ownerId: text('owner_id'),
    subjectType: text('subject_type'),
    subjectId: text('subject_id'),
    currency: text('currency'),
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    periodStart: text('period_start'),
    periodEnd: text('period_end'),
    searchText: text('search_text').notNull().default(''),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  }
}

export const salesMailboxes = pgTable(
  'sales_mailboxes',
  {
    ...salesColumns(),
    name: text('name'),
    scope: text('scope'),
    address: text('address'),
    signature: text('signature'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesMailboxMembers = pgTable(
  'sales_mailbox_members',
  {
    workspaceId: workspaceId(),
    mailboxId: text('mailbox_id').notNull(),
    position: integer('position').notNull(),
    userId: text('user_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.mailboxId, t.position] })],
)

export const salesTemplates = pgTable(
  'sales_templates',
  {
    ...salesColumns(),
    name: text('name'),
    templateKind: text('template_kind'),
    body: text('body'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesTemplateVariables = pgTable(
  'sales_template_variables',
  {
    workspaceId: workspaceId(),
    templateId: text('template_id').notNull(),
    position: integer('position').notNull(),
    name: text('name').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.templateId, t.position] })],
)

export const salesExclusions = pgTable(
  'sales_exclusions',
  { ...salesColumns(), address: text('address'), reason: text('reason') },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesMessages = pgTable(
  'sales_messages',
  {
    ...salesColumns(),
    mailboxId: text('mailbox_id'),
    recipient: text('recipient'),
    subject: text('subject'),
    body: text('body'),
    threadId: text('thread_id'),
    templateId: text('template_id'),
    failureReason: text('failure_reason'),
    acceptanceId: text('acceptance_id'),
    acceptedAt: text('accepted_at'),
    sequenceEnrollmentId: text('sequence_enrollment_id'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesMessageUnresolved = pgTable(
  'sales_message_unresolved',
  {
    workspaceId: workspaceId(),
    messageId: text('message_id').notNull(),
    position: integer('position').notNull(),
    name: text('name').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.messageId, t.position] })],
)

export const salesMessageAttachments = pgTable(
  'sales_message_attachments',
  {
    workspaceId: workspaceId(),
    messageId: text('message_id').notNull(),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    byteSize: integer('byte_size').notNull(),
    digest: text('digest').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.messageId, t.position] })],
)

export const salesConversations = pgTable(
  'sales_conversations',
  {
    ...salesColumns(),
    channel: text('channel'),
    assigneeUserId: text('assignee_user_id'),
    autoCloseAfterMinutes: integer('auto_close_after_minutes'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesChatMessages = pgTable(
  'sales_chat_messages',
  {
    ...salesColumns(),
    conversationId: text('conversation_id'),
    body: text('body'),
    direction: text('direction'),
    delivery: text('delivery'),
    acceptanceId: text('acceptance_id'),
    acceptedAt: text('accepted_at'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesTelephonyConfigs = pgTable(
  'sales_telephony_configs',
  {
    ...salesColumns(),
    displayName: text('display_name'),
    tokenHash: text('token_hash'),
    channel: text('channel'),
    recordingAnalysis: jsonb('recording_analysis').$type<TelephonyRecordingAnalysis>(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesCalls = pgTable(
  'sales_calls',
  {
    ...salesColumns(),
    direction: text('direction'),
    outcome: text('outcome'),
    durationSeconds: integer('duration_seconds'),
    source: text('source'),
    occurredAt: text('occurred_at'),
    phoneKey: text('phone_key'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesSequences = pgTable(
  'sales_sequences',
  {
    ...salesColumns(),
    name: text('name'),
    unenrollOnReply: boolean('unenroll_on_reply').notNull().default(false),
    unenrollOnMeeting: boolean('unenroll_on_meeting').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesSequenceSteps = pgTable(
  'sales_sequence_steps',
  {
    ...salesColumns(),
    sequenceId: text('sequence_id'),
    position: integer('position'),
    stepKind: text('step_kind'),
    delayMinutes: integer('delay_minutes'),
    body: text('body'),
    templateId: text('template_id'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesEnrollments = pgTable(
  'sales_enrollments',
  {
    ...salesColumns(),
    sequenceId: text('sequence_id'),
    mailboxId: text('mailbox_id'),
    nextStepPosition: integer('next_step_position'),
    nextDueAt: text('next_due_at'),
    unenrollReason: text('unenroll_reason'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesTaskItems = pgTable(
  'sales_task_items',
  { ...salesColumns(), body: text('body'), enrollmentId: text('enrollment_id') },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesCallTasks = pgTable(
  'sales_call_tasks',
  { ...salesColumns(), body: text('body'), enrollmentId: text('enrollment_id') },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesMeetings = pgTable(
  'sales_meetings',
  {
    ...salesColumns(),
    kind: text('kind'),
    title: text('title'),
    startsAt: text('starts_at'),
    endsAt: text('ends_at'),
    reminderDueAt: text('reminder_due_at'),
    reminderStatus: text('reminder_status'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesMeetingUsers = pgTable(
  'sales_meeting_users',
  {
    workspaceId: workspaceId(),
    meetingId: text('meeting_id').notNull(),
    role: text('role').notNull(),
    position: integer('position').notNull(),
    userId: text('user_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.meetingId, t.role, t.position] })],
)

export const salesPlaybooks = pgTable(
  'sales_playbooks',
  { ...salesColumns(), name: text('name') },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesPlaybookSteps = pgTable(
  'sales_playbook_steps',
  {
    workspaceId: workspaceId(),
    playbookId: text('playbook_id').notNull(),
    position: integer('position').notNull(),
    stepId: text('step_id').notNull(),
    label: text('label').notNull(),
    fieldKey: text('field_key').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.playbookId, t.position] })],
)

export const salesPlaybookRuns = pgTable(
  'sales_playbook_runs',
  {
    ...salesColumns(),
    playbookId: text('playbook_id'),
    stepId: text('step_id'),
    fieldKey: text('field_key'),
    beforeValue: text('before_value'),
    afterValue: text('after_value'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesFieldValues = pgTable(
  'sales_field_values',
  {
    ...salesColumns(),
    fieldKey: text('field_key'),
    value: text('value'),
    playbookId: text('playbook_id'),
    stepId: text('step_id'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesScoreRules = pgTable(
  'sales_score_rules',
  {
    ...salesColumns(),
    target: text('target'),
    name: text('name'),
    points: integer('points'),
    whenField: text('when_field'),
    whenEquals: text('when_equals'),
    uncertainty: text('uncertainty'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesScores = pgTable(
  'sales_scores',
  {
    ...salesColumns(),
    target: text('target'),
    ruleId: text('rule_id'),
    ruleName: text('rule_name'),
    points: integer('points'),
    evidenceField: text('evidence_field'),
    evidenceObserved: text('evidence_observed'),
    uncertainty: text('uncertainty'),
    source: text('source'),
    availability: text('availability'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesGoals = pgTable(
  'sales_goals',
  { ...salesColumns(), scope: text('scope'), name: text('name'), metric: text('metric') },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesForecastItems = pgTable(
  'sales_forecast_items',
  {
    ...salesColumns(),
    stage: text('stage'),
    category: text('category'),
    coverage: text('coverage'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesForecastCommits = pgTable(
  'sales_forecast_commits',
  { ...salesColumns(), note: text('note'), category: text('category') },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const salesForecastCommitItems = pgTable(
  'sales_forecast_commit_items',
  {
    workspaceId: workspaceId(),
    commitId: text('commit_id').notNull(),
    position: integer('position').notNull(),
    itemId: text('item_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.commitId, t.position] })],
)

export const salesIdempotency = pgTable(
  'sales_idempotency',
  {
    ...salesColumns(),
    requestHash: text('request_hash'),
    responseStatus: integer('response_status'),
    responseBody: text('response_body'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
)

export const SALES_TENANT_TABLES = [
  salesMailboxes,
  salesMailboxMembers,
  salesTemplates,
  salesTemplateVariables,
  salesExclusions,
  salesMessages,
  salesMessageUnresolved,
  salesMessageAttachments,
  salesConversations,
  salesChatMessages,
  salesTelephonyConfigs,
  salesCalls,
  salesSequences,
  salesSequenceSteps,
  salesEnrollments,
  salesTaskItems,
  salesCallTasks,
  salesMeetings,
  salesMeetingUsers,
  salesPlaybooks,
  salesPlaybookSteps,
  salesPlaybookRuns,
  salesFieldValues,
  salesScoreRules,
  salesScores,
  salesGoals,
  salesForecastItems,
  salesForecastCommits,
  salesForecastCommitItems,
  salesIdempotency,
] as const
