import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/**
 * The user's own commerce objects (products, quotes, invoices, payments, customer
 * subscriptions), one row each. The document lives in `data`; the columns beside it are the
 * searchable index (`commerceIndex`) both stores filter and sort on. Never AERA billing.
 */
export const commerceObjects = pgTable(
  'commerce_objects',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    objectType: text('object_type').notNull(),
    id: text('id').notNull(),
    status: text('status').notNull(),
    currency: text('currency'),
    number: integer('number'),
    search: text('search').notNull(),
    docDate: text('doc_date').notNull(),
    dueDate: text('due_date'),
    totalMinor: bigint('total_minor', { mode: 'number' }),
    dealId: text('deal_id'),
    companyId: text('company_id'),
    contactId: text('contact_id'),
    parentId: text('parent_id'),
    version: integer('version').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    data: jsonb('data').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.objectType, table.id] }),
    index('commerce_objects_status_idx').on(table.workspaceId, table.objectType, table.status),
    index('commerce_objects_parent_idx').on(table.workspaceId, table.parentId),
    index('commerce_objects_deal_idx').on(table.workspaceId, table.dealId),
  ],
)

/** Per-workspace document numbers; a number is never handed out twice. */
export const commerceCounters = pgTable(
  'commerce_counters',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    value: integer('value').notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.kind] })],
)

/** First answer to a mutation per (workspace, actor, Idempotency-Key). */
export const commerceObjectIdempotency = pgTable(
  'commerce_object_idempotency',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: integer('status').notNull(),
    body: jsonb('body').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.actorId, table.key] })],
)
