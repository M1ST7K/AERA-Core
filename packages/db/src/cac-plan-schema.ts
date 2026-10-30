import { sql } from 'drizzle-orm'
import { bigint, check, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** Workspace CAC targets keyed by the same deterministic channelKey used by CAC analytics. */
export const workspaceCacPlans = pgTable(
  'workspace_cac_plans',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    channelKey: text('channel_key').notNull(),
    targetMinor: bigint('target_minor', { mode: 'number' }).notNull(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.channelKey] }),
    check('workspace_cac_plans_target_positive', sql`${t.targetMinor} > 0`),
    check('workspace_cac_plans_channel_nonempty', sql`length(trim(${t.channelKey})) > 0`),
  ],
)
