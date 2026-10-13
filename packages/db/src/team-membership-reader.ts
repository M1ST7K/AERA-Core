import type { WorkspaceMembership } from '@aera/domain'
import { asc, eq } from 'drizzle-orm'
import { workspaceMemberships } from './schema'
import type { AeraDatabase } from './store'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

/**
 * Read-only workspace roster projection. Identity enrichment deliberately stays outside the DB
 * package because Auth owns user identity and memberships intentionally have no users-table FK.
 */
export class DrizzleTeamMembershipReader {
  constructor(private readonly db: AeraDatabase) {}

  async listWorkspaceMemberships(workspaceId: string): Promise<WorkspaceMembership[]> {
    const rows = await this.db
      .select()
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspaceId))
      .orderBy(asc(workspaceMemberships.createdAt), asc(workspaceMemberships.id))

    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      userId: row.userId,
      role: row.role,
      status: row.status,
      invitedAt: isoOrNull(row.invitedAt),
      joinedAt: isoOrNull(row.joinedAt),
      createdAt: iso(row.createdAt),
    }))
  }
}
