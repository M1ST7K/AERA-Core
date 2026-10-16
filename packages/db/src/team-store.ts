import { randomUUID } from 'node:crypto'
import { workspaceRoleHasPermission, type WorkspaceMembership } from '@aera/domain'
import { and, count, eq, isNull, sql } from 'drizzle-orm'
import { DrizzleTenantStore, type AeraDatabase } from './store'
import * as s from './schema'

export type DrizzleProfileUser = {
  id: string
  email: string
  displayName: string
  disabled: boolean
}

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))
const membership = (row: typeof s.workspaceMemberships.$inferSelect): WorkspaceMembership => ({
  id: row.id,
  workspaceId: row.workspaceId,
  userId: row.userId,
  role: row.role,
  status: row.status,
  invitedAt: isoOrNull(row.invitedAt),
  joinedAt: isoOrNull(row.joinedAt),
  createdAt: iso(row.createdAt),
})

/** Global identity/profile adapter. It deliberately contains no workspace membership access. */
export class DrizzleProfileDirectory {
  constructor(private readonly db: AeraDatabase) {}

  async findUserByEmail(email: string): Promise<DrizzleProfileUser | undefined> {
    const [row] = await this.db
      .select({ id: s.users.id, email: s.users.email, displayName: s.users.displayName })
      .from(s.users)
      .where(and(eq(s.users.email, email), isNull(s.users.disabledAt)))
      .limit(1)
    return row ? { ...row, disabled: false } : undefined
  }

  async getUser(userId: string): Promise<DrizzleProfileUser | undefined> {
    const [row] = await this.db
      .select({
        id: s.users.id,
        email: s.users.email,
        displayName: s.users.displayName,
        disabledAt: s.users.disabledAt,
      })
      .from(s.users)
      .where(eq(s.users.id, userId))
      .limit(1)
    return row
      ? {
          id: row.id,
          email: row.email,
          displayName: row.displayName,
          disabled: row.disabledAt !== null,
        }
      : undefined
  }

  async updateDisplayName(userId: string, displayName: string): Promise<DrizzleProfileUser | undefined> {
    const [row] = await this.db
      .update(s.users)
      .set({ displayName })
      .where(and(eq(s.users.id, userId), isNull(s.users.disabledAt)))
      .returning({ id: s.users.id, email: s.users.email, displayName: s.users.displayName })
    return row ? { ...row, disabled: false } : undefined
  }
}

/**
 * Extends the canonical tenant store with workspace-bound team operations. Every method is bound
 * to the workspace resolved by `forWorkspace`; callers never pass a workspace id to the write.
 * PostgreSQL advisory locks serialize team writes per workspace and each membership mutation
 * commits its audit record in the same transaction.
 */
export class TeamDrizzleTenantStore extends DrizzleTenantStore {
  constructor(private readonly teamDb: AeraDatabase) {
    super(teamDb)
  }

  override async forWorkspace(workspaceId: string) {
    const base = await super.forWorkspace(workspaceId)
    const db = this.teamDb
    const whereMember = (userId: string) =>
      and(
        eq(s.workspaceMemberships.workspaceId, workspaceId),
        eq(s.workspaceMemberships.userId, userId),
      )
    const lockKey = `aera:workspace-members:${workspaceId}`

    return Object.assign(base, {
      async listTeamMemberships(): Promise<WorkspaceMembership[]> {
        const rows = await db
          .select()
          .from(s.workspaceMemberships)
          .where(eq(s.workspaceMemberships.workspaceId, workspaceId))
        return rows.map(membership)
      },

      async addTeamMember(input: {
        userId: string
        role: 'admin' | 'member'
        actorId: string
        at: string
      }) {
        return db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          const [actor] = await tx
            .select({ role: s.workspaceMemberships.role, status: s.workspaceMemberships.status })
            .from(s.workspaceMemberships)
            .where(whereMember(input.actorId))
            .limit(1)
            .for('update')
          if (
            !actor ||
            actor.status !== 'active' ||
            !workspaceRoleHasPermission(actor.role, 'members.manage')
          )
            return { kind: 'forbidden' as const }

          const [existing] = await tx
            .select()
            .from(s.workspaceMemberships)
            .where(whereMember(input.userId))
            .limit(1)
            .for('update')
          if (existing?.role === 'owner') return { kind: 'owner' as const }
          if (existing?.status === 'active') return { kind: 'exists' as const }

          const [workspace] = await tx
            .select({ maxUsers: s.workspaces.maxUsers })
            .from(s.workspaces)
            .where(eq(s.workspaces.id, workspaceId))
            .limit(1)
          if (!workspace) return { kind: 'missing' as const }
          const [usage] = await tx
            .select({ used: count() })
            .from(s.workspaceMemberships)
            .innerJoin(s.users, eq(s.users.id, s.workspaceMemberships.userId))
            .where(
              and(
                eq(s.workspaceMemberships.workspaceId, workspaceId),
                eq(s.workspaceMemberships.status, 'active'),
                isNull(s.users.disabledAt),
              ),
            )
          if (Number(usage?.used ?? 0) >= workspace.maxUsers) return { kind: 'seat-limit' as const }

          const [row] = await tx
            .insert(s.workspaceMemberships)
            .values({
              id: existing?.id ?? `mem_${randomUUID()}`,
              workspaceId,
              userId: input.userId,
              role: input.role,
              status: 'active',
              invitedAt: existing?.invitedAt ?? null,
              joinedAt: existing?.joinedAt ?? input.at,
              createdAt: existing?.createdAt ?? input.at,
            })
            .onConflictDoUpdate({
              target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
              set: {
                role: input.role,
                status: 'active',
                joinedAt: sql`coalesce(${s.workspaceMemberships.joinedAt}, ${input.at})`,
              },
            })
            .returning()
          if (!row) throw new Error('Team membership write failed')
          await tx.insert(s.auditLog).values({
            id: randomUUID(),
            workspaceId,
            actorId: input.actorId,
            action: 'role_changed',
            targetType: 'workspace_member',
            targetId: input.userId,
            at: input.at,
            details: { operation: existing ? 'reactivated' : 'added', role: input.role },
          })
          return { kind: 'ok' as const, membership: membership(row), created: !existing }
        })
      },

      async changeTeamMemberRole(input: {
        userId: string
        role: 'admin' | 'member'
        actorId: string
        at: string
      }) {
        return db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          const [actor] = await tx
            .select({ role: s.workspaceMemberships.role, status: s.workspaceMemberships.status })
            .from(s.workspaceMemberships)
            .where(whereMember(input.actorId))
            .limit(1)
            .for('update')
          if (
            !actor ||
            actor.status !== 'active' ||
            !workspaceRoleHasPermission(actor.role, 'members.manage')
          )
            return { kind: 'forbidden' as const }

          const [existing] = await tx
            .select()
            .from(s.workspaceMemberships)
            .where(whereMember(input.userId))
            .limit(1)
            .for('update')
          if (!existing) return { kind: 'missing' as const }
          if (existing.role === 'owner') return { kind: 'owner' as const }
          const [row] = await tx
            .update(s.workspaceMemberships)
            .set({ role: input.role })
            .where(whereMember(input.userId))
            .returning()
          if (!row) return { kind: 'missing' as const }
          await tx.insert(s.auditLog).values({
            id: randomUUID(),
            workspaceId,
            actorId: input.actorId,
            action: 'role_changed',
            targetType: 'workspace_member',
            targetId: input.userId,
            at: input.at,
            details: { operation: 'role_updated', from: existing.role, to: input.role },
          })
          return { kind: 'ok' as const, membership: membership(row), created: false }
        })
      },

      async suspendTeamMember(input: { userId: string; actorId: string; at: string }) {
        return db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          const [actor] = await tx
            .select({ role: s.workspaceMemberships.role, status: s.workspaceMemberships.status })
            .from(s.workspaceMemberships)
            .where(whereMember(input.actorId))
            .limit(1)
            .for('update')
          if (
            !actor ||
            actor.status !== 'active' ||
            !workspaceRoleHasPermission(actor.role, 'members.manage')
          )
            return { kind: 'forbidden' as const }

          const [existing] = await tx
            .select()
            .from(s.workspaceMemberships)
            .where(whereMember(input.userId))
            .limit(1)
            .for('update')
          if (!existing) return { kind: 'missing' as const }
          if (existing.role === 'owner') return { kind: 'owner' as const }
          const [row] = await tx
            .update(s.workspaceMemberships)
            .set({ status: 'suspended' })
            .where(whereMember(input.userId))
            .returning()
          if (!row) return { kind: 'missing' as const }
          await tx.insert(s.auditLog).values({
            id: randomUUID(),
            workspaceId,
            actorId: input.actorId,
            action: 'role_changed',
            targetType: 'workspace_member',
            targetId: input.userId,
            at: input.at,
            details: { operation: 'suspended', role: existing.role },
          })
          return { kind: 'ok' as const, membership: membership(row), created: false }
        })
      },
    })
  }
}
