import { randomUUID } from 'node:crypto'
import type {
  WorkspaceInvite,
  WorkspaceInviteAcceptResult,
  WorkspaceMembership,
} from '@aera/domain'
import { and, count, eq, inArray, isNull } from 'drizzle-orm'
import * as s from './schema'
import { DrizzleTenantStore, type AeraDatabase } from './store'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function inviteDto(row: typeof s.workspaceInvites.$inferSelect): WorkspaceInvite {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    email: row.email,
    role: row.role as WorkspaceInvite['role'],
    tokenHash: row.tokenHash,
    expiresAt: iso(row.expiresAt),
    acceptedAt: isoOrNull(row.acceptedAt),
    revokedAt: isoOrNull(row.revokedAt),
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
  }
}

/**
 * API-facing PostgreSQL store with lifecycle fencing for invite acceptance.
 *
 * The workspace row lock serializes invite acceptance with suspension/deletion updates made by
 * any API process. If deletion commits first, acceptance observes `deleted` and refuses it. If
 * acceptance owns the row first, it linearizes before deletion and the later delete still removes
 * workspace access. No invitation can create usable membership after a committed delete.
 */
export class LifecycleDrizzleTenantStore extends DrizzleTenantStore {
  constructor(private readonly lifecycleDb: AeraDatabase) {
    super(lifecycleDb)
  }

  override async acceptWorkspaceInvite(input: {
    tokenHash: string
    userId: string
    email: string
    at: string
    maxMembers: number
  }): Promise<WorkspaceInviteAcceptResult> {
    return this.lifecycleDb.transaction(async (tx) => {
      const [found] = await tx
        .select()
        .from(s.workspaceInvites)
        .where(eq(s.workspaceInvites.tokenHash, input.tokenHash))
        .limit(1)
      if (!found) return { outcome: 'NOT_FOUND' }

      const [workspace] = await tx
        .select({ status: s.workspaces.status })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, found.workspaceId))
        .for('update')
        .limit(1)
      if (!workspace || workspace.status !== 'active') return { outcome: 'WORKSPACE_INACTIVE' }

      const [row] = await tx
        .select()
        .from(s.workspaceInvites)
        .where(eq(s.workspaceInvites.id, found.id))
        .for('update')
        .limit(1)
      if (!row) return { outcome: 'NOT_FOUND' }
      if (row.revokedAt !== null) return { outcome: 'REVOKED' }
      if (row.acceptedAt !== null) return { outcome: 'ALREADY_ACCEPTED' }
      if (iso(row.expiresAt) <= input.at) return { outcome: 'EXPIRED' }
      if (row.email !== input.email) return { outcome: 'EMAIL_MISMATCH' }

      const [existingMembership] = await tx
        .select()
        .from(s.workspaceMemberships)
        .where(
          and(
            eq(s.workspaceMemberships.workspaceId, row.workspaceId),
            eq(s.workspaceMemberships.userId, input.userId),
          ),
        )
        .limit(1)
      if (
        existingMembership &&
        (existingMembership.status === 'active' || existingMembership.status === 'suspended')
      ) {
        return { outcome: 'ALREADY_MEMBER' }
      }

      const [[occupied]] = await Promise.all([
        tx
          .select({ value: count() })
          .from(s.workspaceMemberships)
          .where(
            and(
              eq(s.workspaceMemberships.workspaceId, row.workspaceId),
              inArray(s.workspaceMemberships.status, ['active', 'suspended']),
            ),
          ),
      ])
      if ((occupied?.value ?? 0) >= input.maxMembers) return { outcome: 'LIMIT_EXCEEDED' }

      const [accepted] = await tx
        .update(s.workspaceInvites)
        .set({ acceptedAt: input.at })
        .where(
          and(
            eq(s.workspaceInvites.id, row.id),
            isNull(s.workspaceInvites.acceptedAt),
            isNull(s.workspaceInvites.revokedAt),
          ),
        )
        .returning()
      if (!accepted) return { outcome: 'ALREADY_ACCEPTED' }

      const membershipValues: typeof s.workspaceMemberships.$inferInsert = {
        id: existingMembership?.id ?? `mem_${randomUUID()}`,
        workspaceId: row.workspaceId,
        userId: input.userId,
        role: row.role,
        status: 'active',
        invitedAt: existingMembership?.invitedAt ?? row.createdAt,
        joinedAt: existingMembership?.joinedAt ?? input.at,
        createdAt: existingMembership?.createdAt ?? row.createdAt,
      }

      const [membershipRow] = await tx
        .insert(s.workspaceMemberships)
        .values(membershipValues)
        .onConflictDoUpdate({
          target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
          set: {
            role: row.role,
            status: 'active',
            invitedAt: membershipValues.invitedAt,
            joinedAt: membershipValues.joinedAt,
          },
        })
        .returning()
      if (!membershipRow) throw new Error('Workspace membership was not persisted')

      const membership: WorkspaceMembership = {
        id: membershipRow.id,
        workspaceId: membershipRow.workspaceId,
        userId: membershipRow.userId,
        role: membershipRow.role,
        status: membershipRow.status,
        invitedAt: membershipRow.invitedAt,
        joinedAt: membershipRow.joinedAt,
        createdAt: membershipRow.createdAt,
      }
      return { outcome: 'ACCEPTED', invite: inviteDto(accepted), membership }
    })
  }
}
