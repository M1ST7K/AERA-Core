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

/**
 * OAuth 2.1 for the read-only MCP endpoint (sign-in through AERA for ChatGPT, Claude and other
 * MCP clients). Clients register themselves (RFC 7591) and are always public (PKCE, no secret).
 * Every secret (code, access, refresh) is stored only as a SHA-256 digest.
 */
export const mcpOauthClients = pgTable('mcp_oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  createdAt: tstz('created_at').notNull(),
})

/** One authorization request: pending (10 min) → decided by a workspace owner/admin → code. */
export const mcpOauthAuthorizations = pgTable(
  'mcp_oauth_authorizations',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => mcpOauthClients.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    state: text('state'),
    codeChallenge: text('code_challenge').notNull(),
    requestedScopes: jsonb('requested_scopes').$type<WorkspaceApiKeyScope[]>().notNull(),
    resource: text('resource'),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    decision: text('decision').$type<'approved' | 'denied'>(),
    decidedAt: tstz('decided_at'),
    userId: text('user_id'),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<WorkspaceApiKeyScope[]>(),
    codeDigest: text('code_digest'),
    codeExpiresAt: tstz('code_expires_at'),
    codeUsedAt: tstz('code_used_at'),
    grantId: text('grant_id'),
  },
  (t) => [uniqueIndex('mcp_oauth_authorizations_code_unique').on(t.codeDigest)],
)

/** A live connection of one MCP client to one workspace, approved by one owner/admin. */
export const mcpOauthGrants = pgTable(
  'mcp_oauth_grants',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => mcpOauthClients.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    scopes: jsonb('scopes').$type<WorkspaceApiKeyScope[]>().notNull(),
    resource: text('resource'),
    accessDigest: text('access_digest').notNull(),
    accessExpiresAt: tstz('access_expires_at').notNull(),
    refreshDigest: text('refresh_digest').notNull(),
    refreshExpiresAt: tstz('refresh_expires_at').notNull(),
    createdAt: tstz('created_at').notNull(),
    lastUsedAt: tstz('last_used_at'),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    uniqueIndex('mcp_oauth_grants_access_unique').on(t.accessDigest),
    uniqueIndex('mcp_oauth_grants_refresh_unique').on(t.refreshDigest),
    index('mcp_oauth_grants_workspace_idx').on(t.workspaceId, t.revokedAt),
  ],
)

/**
 * Every refresh token a grant has rotated out, for the grant's lifetime. Any of them coming back
 * means a copy leaked, so the whole connection is revoked (not only the latest predecessor).
 */
export const mcpOauthRefreshHistory = pgTable(
  'mcp_oauth_refresh_history',
  {
    digest: text('digest').primaryKey(),
    grantId: text('grant_id')
      .notNull()
      .references(() => mcpOauthGrants.id, { onDelete: 'cascade' }),
    rotatedAt: tstz('rotated_at').notNull(),
  },
  (t) => [index('mcp_oauth_refresh_history_grant_idx').on(t.grantId)],
)
