import type { ClientRiskRules } from '@aera/domain'
import { boolean, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** Workspace-scoped churn-risk transition rules. Absence of a row means domain defaults. */
export const clientRiskSettings = pgTable('client_risk_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  rules: jsonb('rules').$type<Partial<ClientRiskRules>>().notNull(),
})

/**
 * Persistent episode state. `episode` increments only when an inactive client enters churn risk;
 * evidence/reason changes while the client remains risky do not create another episode.
 */
export const clientRiskEpisodes = pgTable(
  'client_risk_episodes',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    clientType: text('client_type').$type<'company' | 'contact'>().notNull(),
    clientId: text('client_id').notNull(),
    episode: integer('episode').notNull().default(0),
    active: boolean('active').notNull().default(false),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.clientType, t.clientId] })],
)
