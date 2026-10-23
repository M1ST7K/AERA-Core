import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import type { WorkState } from '@aera/domain'
import { workspaces } from './schema'

const tstz = (name: string) => text(name)

const workspace = () =>
  text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' })

export const workTasks = pgTable(
  'work_tasks',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    title: text('title').notNull(),
    body: text('body'),
    type: text('type').notNull(),
    status: text('status').notNull(),
    dueAt: tstz('due_at'),
    reminderMinutes: integer('reminder_minutes'),
    ownerId: text('owner_id'),
    origin: text('origin').notNull(),
    version: integer('version').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [index('work_tasks_workspace_idx').on(t.workspaceId, t.updatedAt)],
)

export const workNotes = pgTable(
  'work_notes',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    body: text('body').notNull(),
    format: text('format').notNull(),
    authorId: text('author_id').notNull(),
    version: integer('version').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('work_notes_workspace_idx').on(t.workspaceId)],
)

export const workActivities = pgTable(
  'work_activities',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    type: text('type').notNull(),
    recognised: boolean('recognised').notNull(),
    occurredAt: tstz('occurred_at').notNull(),
    title: text('title'),
    summary: text('summary'),
    actorId: text('actor_id'),
    origin: text('origin'),
    correlationId: text('correlation_id'),
  },
  (t) => [index('work_activities_workspace_idx').on(t.workspaceId, t.occurredAt)],
)

export const workLinks = pgTable(
  'work_links',
  {
    workspaceId: workspace(),
    fromType: text('from_type').notNull(),
    fromId: text('from_id').notNull(),
    toType: text('to_type').notNull(),
    toId: text('to_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.fromType, t.fromId, t.toType, t.toId] }),
    index('work_links_target_idx').on(t.workspaceId, t.toType, t.toId),
  ],
)

export const workRecords = pgTable(
  'work_records',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    entityType: text('entity_type').notNull(),
    externalId: text('external_id'),
    email: text('email'),
    domain: text('domain'),
    sku: text('sku'),
    fields: jsonb('fields').notNull(),
    tags: jsonb('tags').notNull(),
    stage: text('stage'),
    version: integer('version').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('work_records_workspace_idx').on(t.workspaceId, t.entityType),
    index('work_records_email_idx').on(t.workspaceId, t.email),
    index('work_records_domain_idx').on(t.workspaceId, t.domain),
    index('work_records_sku_idx').on(t.workspaceId, t.sku),
  ],
)

export const workAttachments = pgTable(
  'work_attachments',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    contentBase64: text('content_base64').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [index('work_attachments_workspace_idx').on(t.workspaceId)],
)

export const workImports = pgTable(
  'work_imports',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    status: text('status').notNull(),
    entityType: text('entity_type').notNull(),
    mode: text('mode').notNull(),
    format: text('format').notNull(),
    fileName: text('file_name').notNull(),
    acceptedRows: integer('accepted_rows').notNull(),
    rejectedRows: integer('rejected_rows').notNull(),
    issues: jsonb('issues').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [index('work_imports_workspace_idx').on(t.workspaceId)],
)

export const workExports = pgTable(
  'work_exports',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    status: text('status').notNull(),
    entityType: text('entity_type').notNull(),
    format: text('format').notNull(),
    filter: jsonb('filter').notNull(),
    contentBase64: text('content_base64').notNull(),
    contentType: text('content_type').notNull(),
    fileName: text('file_name').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [index('work_exports_workspace_idx').on(t.workspaceId)],
)

export const workDuplicates = pgTable(
  'work_duplicates',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    entityType: text('entity_type').notNull(),
    survivorId: text('survivor_id').notNull(),
    duplicateId: text('duplicate_id').notNull(),
    fields: jsonb('fields').notNull(),
    deterministic: boolean('deterministic').notNull(),
    policy: text('policy').notNull(),
    status: text('status').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [index('work_duplicates_workspace_idx').on(t.workspaceId, t.status)],
)

export const workDuplicateEvents = pgTable(
  'work_duplicate_events',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    suggestionId: text('suggestion_id').notNull(),
    action: text('action').notNull(),
    actorId: text('actor_id').notNull(),
    at: tstz('at').notNull(),
  },
  (t) => [index('work_duplicate_events_workspace_idx').on(t.workspaceId)],
)

export const workViews = pgTable(
  'work_views',
  {
    id: text('id').primaryKey(),
    workspaceId: workspace(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    target: text('target').notNull(),
    query: jsonb('query').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [uniqueIndex('work_views_user_idx').on(t.workspaceId, t.userId, t.id)],
)

export const workIdempotency = pgTable(
  'work_idempotency',
  {
    workspaceId: workspace(),
    key: text('key').notNull(),
    hash: text('hash').notNull(),
    status: integer('status').notNull(),
    body: jsonb('body').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.key] })],
)

export type WorkRowState = WorkState
