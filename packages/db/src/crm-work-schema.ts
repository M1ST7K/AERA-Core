import { boolean, index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** `[{ objectType, objectId }]` — the CRM records a task, note or engagement belongs to. */
type RelatedRefs = { objectType: string; objectId: string }[]

export const crmTasks = pgTable(
  'crm_tasks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    type: text('type').notNull(),
    status: text('status').notNull(),
    priority: text('priority').notNull(),
    dueAt: tstz('due_at'),
    remindAt: tstz('remind_at'),
    ownerId: text('owner_id').notNull(),
    related: jsonb('related').$type<RelatedRefs>().notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    completedAt: tstz('completed_at'),
    version: integer('version').notNull(),
    deletedAt: tstz('deleted_at'),
  },
  (t) => [
    index('crm_tasks_workspace_due_idx').on(t.workspaceId, t.status, t.dueAt),
    index('crm_tasks_workspace_owner_idx').on(t.workspaceId, t.ownerId, t.status),
    index('crm_tasks_related_idx').using('gin', t.related),
  ],
)

export const crmNotes = pgTable(
  'crm_notes',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    related: jsonb('related').$type<RelatedRefs>().notNull(),
    pinned: boolean('pinned').notNull(),
    authorId: text('author_id').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    version: integer('version').notNull(),
    deletedAt: tstz('deleted_at'),
  },
  (t) => [
    index('crm_notes_workspace_idx').on(t.workspaceId, t.createdAt),
    index('crm_notes_related_idx').using('gin', t.related),
  ],
)

export const crmEngagements = pgTable(
  'crm_engagements',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    related: jsonb('related').$type<RelatedRefs>().notNull(),
    occurredAt: tstz('occurred_at').notNull(),
    direction: text('direction'),
    outcome: text('outcome'),
    durationSec: integer('duration_sec'),
    subject: text('subject'),
    body: text('body'),
    authorId: text('author_id').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    version: integer('version').notNull(),
    deletedAt: tstz('deleted_at'),
  },
  (t) => [
    index('crm_engagements_workspace_idx').on(t.workspaceId, t.occurredAt),
    index('crm_engagements_related_idx').using('gin', t.related),
  ],
)

export const CRM_WORK_TENANT_TABLES = [crmTasks, crmNotes, crmEngagements] as const
