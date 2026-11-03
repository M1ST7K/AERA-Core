import {
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import type { AccessGrants, McpPiiPolicy } from '@aera/domain'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** Groups of workspace members; record access with scope `team` reaches the whole group. */
export const accessTeams = pgTable(
  'access_teams',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('access_teams_workspace_name_unique').on(t.workspaceId, t.name),
    // Target of the composite FK below: a member row can only point at a team of its workspace.
    unique('access_teams_workspace_id_unique').on(t.workspaceId, t.id),
  ],
)

export const accessTeamMembers = pgTable(
  'access_team_members',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    teamId: text('team_id').notNull(),
    userId: text('user_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    foreignKey({
      name: 'access_team_members_workspace_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [accessTeams.workspaceId, accessTeams.id],
    }).onDelete('cascade'),
    index('access_team_members_workspace_user_idx').on(t.workspaceId, t.userId),
  ],
)

export const accessPermissionSets = pgTable(
  'access_permission_sets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    grants: jsonb('grants').$type<AccessGrants>().notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('access_permission_sets_workspace_name_unique').on(t.workspaceId, t.name),
    unique('access_permission_sets_workspace_id_unique').on(t.workspaceId, t.id),
  ],
)

/** At most one permission set per member; no row means the role default. */
export const accessAssignments = pgTable(
  'access_assignments',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    permissionSetId: text('permission_set_id').notNull(),
    assignedBy: text('assigned_by').notNull(),
    assignedAt: tstz('assigned_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    // A set of another workspace can never be assigned, whatever the caller passes.
    foreignKey({
      name: 'access_assignments_workspace_set_fk',
      columns: [t.workspaceId, t.permissionSetId],
      foreignColumns: [accessPermissionSets.workspaceId, accessPermissionSets.id],
    }).onDelete('restrict'),
    index('access_assignments_set_idx').on(t.permissionSetId),
  ],
)

export type WorkspaceApiKeyScope = 'metrics.read' | 'funnel.read' | 'signals.read' | 'ask.read'

/** Workspace machine credential. `secretDigest` is irreversible; plaintext is never persisted. */
export const workspaceApiKeys = pgTable(
  'workspace_api_keys',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    digestVersion: text('digest_version').notNull(),
    secretDigest: text('secret_digest').notNull(),
    scopes: jsonb('scopes').$type<WorkspaceApiKeyScope[]>().notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
    lastUsedAt: tstz('last_used_at'),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    uniqueIndex('workspace_api_keys_digest_unique').on(t.secretDigest),
    index('workspace_api_keys_workspace_active_idx').on(t.workspaceId, t.revokedAt),
    index('workspace_api_keys_prefix_idx').on(t.prefix),
  ],
)

/**
 * Per-field MCP personal-data policy. No row means every field is hidden (152-FZ default).
 * MCP tools stay read-only; this table only changes how existing facts are projected.
 */
export const workspaceMcpPiiSettings = pgTable('workspace_mcp_pii_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  fields: jsonb('fields').$type<McpPiiPolicy>().notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})
