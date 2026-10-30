import type { ClientRiskRules } from '@aera/domain'
import { jsonb, pgTable, text } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/** Workspace-scoped churn-risk transition rules. Absence of a row means domain defaults. */
export const clientRiskSettings = pgTable('client_risk_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  rules: jsonb('rules').$type<Partial<ClientRiskRules>>().notNull(),
})
