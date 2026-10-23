import { check, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** Sales targets (Major 6). Archived, never deleted; one active goal per key. */
export const salesGoals = pgTable(
  'sales_goals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    metric: text('metric').notNull(),
    scope: text('scope').notNull(),
    ownerUserId: text('owner_user_id'),
    periodKind: text('period_kind').notNull(),
    periodStart: text('period_start').notNull(),
    target: integer('target').notNull(),
    currency: text('currency'),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    archivedAt: tstz('archived_at'),
  },
  (table) => [
    index('sales_goals_workspace_idx').on(table.workspaceId, table.periodStart),
    uniqueIndex('sales_goals_active_key_uq')
      .on(
        table.workspaceId,
        table.metric,
        table.scope,
        sql`coalesce(${table.ownerUserId}, '')`,
        table.periodStart,
      )
      .where(sql`${table.archivedAt} is null`),
    check(
      'sales_goals_metric_check',
      sql`${table.metric} in ('verified_paid_revenue', 'net_verified_revenue', 'completed_outcomes')`,
    ),
    check(
      'sales_goals_scope_check',
      sql`(${table.scope} = 'workspace' and ${table.ownerUserId} is null) or (${table.scope} = 'user' and ${table.ownerUserId} is not null)`,
    ),
    check('sales_goals_period_kind_check', sql`${table.periodKind} in ('month', 'quarter')`),
    check('sales_goals_target_check', sql`${table.target} > 0`),
  ],
)

/** A person's own forecast call for a month. Append-only. */
export const forecastSubmissions = pgTable(
  'forecast_submissions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    periodStart: text('period_start').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    note: text('note'),
    submittedAt: tstz('submitted_at').notNull(),
  },
  (table) => [
    index('forecast_submissions_period_idx').on(
      table.workspaceId,
      table.periodStart,
      table.submittedAt,
    ),
    check('forecast_submissions_amount_check', sql`${table.amountMinor} >= 0`),
  ],
)

export const SALES_TENANT_TABLES = [salesGoals, forecastSubmissions] as const
