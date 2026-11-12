import { bigint, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/**
 * «План продаж»: a monthly target per manager (owner_key = user id) or for the whole team
 * (owner_key = '*'). Actuals are computed from native CRM deals and tasks, never stored here.
 */
export const salesPlans = pgTable(
  'sales_plans',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** YYYY-MM in the workspace time zone. */
    period: text('period').notNull(),
    ownerKey: text('owner_key').notNull(),
    metric: text('metric').notNull(),
    /** Minor units for won_amount, a count otherwise. */
    target: bigint('target', { mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedBy: text('updated_by'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.period, t.ownerKey, t.metric] })],
)
