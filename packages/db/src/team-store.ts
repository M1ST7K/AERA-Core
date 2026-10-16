import { randomUUID } from 'node:crypto'
import type { WorkspaceMembershipStatus, WorkspaceRole } from '@aera/domain'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

export type DrizzleTeamUser = {
  id: string
  email: string
  displayName: string
}

export type DrizzleTeamMember = DrizzleTeamUser & {
  membershipId: string
  workspaceId: string
  userId: string
  role: WorkspaceRole
  status: WorkspaceMembershipStatus
  invitedAt: string | null
  joinedAt: string | null
  createdAt: string
}

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

export class DrizzleTeamDirectory {
  constructor(private readonly db: AeraDatabase) {}

  async findUserByEmail(email: string): Promise<DrizzleTeamUser | undefined> {
    const [row] = await this.db
      .select({ id: s.users.id, email: s.users.email, displayName: s.users.displayName })
      .from(s.users)
      .where(and(eq(s.users.email, email), isNull(s.users.disabledAt)))
      .limit(1)
    return row
  }

  async updateDisplayName(userId: string, displayName: string): Promise<DrizzleTeamUser | undefined> {
    const [row] = await this.db
      .update(s.users)
      .set({ displayName })
      .where(and(eq(s.users.id, userId), isNull(s.users.disabledAt)))
      .returning({ id: s.users.id, email: s.users.email, displayName: s.users.displayName })
    return row
  }

  async listWorkspaceMembers(workspaceId: string): Promise<DrizzleTeamMember[]> {
    const rows = await this.db
      .select({
        membershipId: s.workspaceMemberships.id,
        workspaceId: s.workspaceMemberships.workspaceId,
        userId: s.workspaceMemberships.userId,
        role: s.workspaceMemberships.role,
        status: s.workspaceMemberships.status,
        invitedAt: s.workspaceMemberships.invitedAt,
        joinedAt: s.workspaceMemberships.joinedAt,
        createdAt: s.workspaceMemberships.createdAt,
        id: s.users.id,
        email: s.users.email,
        displayName: s.users.displayName,
      })
      .from(s.workspaceMemberships)
      .innerJoin(s.users, eq(s.users.id, s.workspaceMemberships.userId))
      .where(eq(s.workspaceMemberships.workspaceId, workspaceId))
      .orderBy(asc(s.workspaceMemberships.createdAt), asc(s.workspaceMemberships.userId))
    return rows.map((row) => ({
      ...row,
      invitedAt: isoOrNull(row.invitedAt),
      joinedAt: isoOrNull(row.joinedAt),
      createdAt: iso(row.createdAt),
    }))
  }

  async upsertWorkspaceMember(input: {
    workspaceId: string
    userId: string
    role: Exclude<WorkspaceRole, 'owner'>
    status: WorkspaceMembershipStatus
  }): Promise<DrizzleTeamMember> {
    const now = new Date().toISOString()
    await this.db
      .insert(s.workspaceMemberships)
      .values({
        id: `mem_${randomUUID()}`,
        workspaceId: input.workspaceId,
        userId: input.userId,
        role: input.role,
        status: input.status,
        invitedAt: input.status === 'invited' ? now : null,
        joinedAt: input.status === 'active' ? now : null,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
        set: {
          role: input.role,
          status: input.status,
          invitedAt:
            input.status === 'invited'
              ? sql`coalesce(${s.workspaceMemberships.invitedAt}, ${now})`
              : s.workspaceMemberships.invitedAt,
          joinedAt:
            input.status === 'active'
              ? sql`coalesce(${s.workspaceMemberships.joinedAt}, ${now})`
              : s.workspaceMemberships.joinedAt,
        },
      })

    const [member] = await this.db
      .select({
        membershipId: s.workspaceMemberships.id,
        workspaceId: s.workspaceMemberships.workspaceId,
        userId: s.workspaceMemberships.userId,
        role: s.workspaceMemberships.role,
        status: s.workspaceMemberships.status,
        invitedAt: s.workspaceMemberships.invitedAt,
        joinedAt: s.workspaceMemberships.joinedAt,
        createdAt: s.workspaceMemberships.createdAt,
        id: s.users.id,
        email: s.users.email,
        displayName: s.users.displayName,
      })
      .from(s.workspaceMemberships)
      .innerJoin(s.users, eq(s.users.id, s.workspaceMemberships.userId))
      .where(
        and(
          eq(s.workspaceMemberships.workspaceId, input.workspaceId),
          eq(s.workspaceMemberships.userId, input.userId),
        ),
      )
      .limit(1)
    if (!member) throw new Error('Workspace member write was not readable')
    return {
      ...member,
      invitedAt: isoOrNull(member.invitedAt),
      joinedAt: isoOrNull(member.joinedAt),
      createdAt: iso(member.createdAt),
    }
  }
}
