import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/** «Цепочки»: multi-step follow-up sequences sent from the manager's own mailbox. */
export const outreachSequences = pgTable(
  'outreach_sequences',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').notNull(),
    /** [{ id, kind, delayDays, subject, body }] in send order. */
    steps: jsonb('steps').$type<unknown[]>().notNull(),
    stopOnReply: boolean('stop_on_reply').notNull(),
    stopOnMeeting: boolean('stop_on_meeting').notNull(),
    /** Sending window in the workspace time zone: { days: [1..7], from: 'HH:MM', to: 'HH:MM' }. */
    sendWindow: jsonb('send_window').$type<unknown>().notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [index('outreach_sequences_ws_idx').on(t.workspaceId)],
)

export const outreachEnrollments = pgTable(
  'outreach_enrollments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sequenceId: text('sequence_id').notNull(),
    contactId: text('contact_id').notNull(),
    dealId: text('deal_id'),
    email: text('email').notNull(),
    senderUserId: text('sender_user_id').notNull(),
    status: text('status').notNull(),
    stopReason: text('stop_reason'),
    nextStep: integer('next_step').notNull(),
    nextAt: timestamp('next_at', { withTimezone: true, mode: 'string' }),
    threadMessageId: text('thread_message_id'),
    threadSubject: text('thread_subject'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [
    index('outreach_enrollments_seq_idx').on(t.workspaceId, t.sequenceId),
    index('outreach_enrollments_due_idx').on(t.status, t.nextAt),
    index('outreach_enrollments_contact_idx').on(t.workspaceId, t.contactId),
  ],
)

/** One row per executed step: the audit trail and the source of per-step statistics. */
export const outreachStepRuns = pgTable(
  'outreach_step_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sequenceId: text('sequence_id').notNull(),
    enrollmentId: text('enrollment_id').notNull(),
    stepId: text('step_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    senderUserId: text('sender_user_id').notNull(),
    mailMessageId: text('mail_message_id'),
    taskId: text('task_id'),
    error: text('error'),
    at: timestamp('at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [
    uniqueIndex('outreach_step_runs_once_uq').on(t.enrollmentId, t.stepId),
    index('outreach_step_runs_seq_idx').on(t.workspaceId, t.sequenceId),
    index('outreach_step_runs_sender_idx').on(t.senderUserId, t.at),
  ],
)
