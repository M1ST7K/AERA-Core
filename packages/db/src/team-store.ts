import { randomUUID } from 'node:crypto'
import {
  isInvitePending,
  workspaceRoleHasPermission,
  type WorkspaceInvite,
  type WorkspaceMembership,
} from '@aera/domain'
import { and, count, eq, gt, isNull, ne, sql } from 'drizzle-orm'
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

const invite = (row: typeof s.workspaceInvites.$inferSelect): WorkspaceInvite => ({
  id: row.id,
  workspaceId: row.workspaceId,
  email: row.email,
  role: row.role === 'owner' ? 'member' : row.role,
  invitedBy: row.invitedBy,
  createdAt: iso(row.createdAt),
  expiresAt: iso(row.expiresAt),
  acceptedAt: isoOrNull(row.acceptedAt),
  revokedAt: isoOrNull(row.revokedAt),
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

  /** True for any account on this address, disabled ones included. */
  async emailRegistered(email: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: s.users.id })
      .from(s.users)
      .where(eq(s.users.email, email))
      .limit(1)
    return Boolean(row)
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

  async updateDisplayName(
    userId: string,
    displayName: string,
  ): Promise<DrizzleProfileUser | undefined> {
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
    type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
    const canManage = async (tx: Tx, actorId: string) => {
      const [actor] = await tx
        .select({ role: s.workspaceMemberships.role, status: s.workspaceMemberships.status })
        .from(s.workspaceMemberships)
        .where(whereMember(actorId))
        .limit(1)
        .for('update')
      return Boolean(
        actor &&
        actor.status === 'active' &&
        workspaceRoleHasPermission(actor.role, 'members.manage'),
      )
    }
    const activeSeats = async (tx: Tx) => {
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
      return Number(usage?.used ?? 0)
    }
    const pendingSeats = async (tx: Tx, where: ReturnType<typeof and>) => {
      const [pending] = await tx.select({ n: count() }).from(s.workspaceInvites).where(where)
      return Number(pending?.n ?? 0)
    }

    return Object.assign(base, {
      async listInvites(): Promise<WorkspaceInvite[]> {
        const rows = await db
          .select()
          .from(s.workspaceInvites)
          .where(eq(s.workspaceInvites.workspaceId, workspaceId))
        return rows.map(invite)
      },

      async findInviteByTokenHash(tokenHash: string): Promise<WorkspaceInvite | undefined> {
        const [row] = await db
          .select()
          .from(s.workspaceInvites)
          .where(
            and(
              eq(s.workspaceInvites.workspaceId, workspaceId),
              eq(s.workspaceInvites.tokenHash, tokenHash),
            ),
          )
          .limit(1)
        return row ? invite(row) : undefined
      },

      async createInvite(input: {
        email: string
        role: 'admin' | 'member'
        tokenHash: string
        actorId: string
        at: string
        expiresAt: string
      }) {
        return db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          if (!(await canManage(tx, input.actorId))) return { kind: 'forbidden' as const }
          const [workspace] = await tx
            .select({ maxUsers: s.workspaces.maxUsers })
            .from(s.workspaces)
            .where(eq(s.workspaces.id, workspaceId))
            .limit(1)
          if (!workspace) return { kind: 'forbidden' as const }
          const pendingFor = and(
            eq(s.workspaceInvites.workspaceId, workspaceId),
            isNull(s.workspaceInvites.acceptedAt),
            isNull(s.workspaceInvites.revokedAt),
            gt(s.workspaceInvites.expiresAt, input.at),
          )
          const [same] = await tx
            .select()
            .from(s.workspaceInvites)
            .where(and(pendingFor, eq(s.workspaceInvites.email, input.email)))
            .limit(1)
            .for('update')
          if (same) {
            // Sending again replaces the link and restarts the clock; the seat is already held.
            const [row] = await tx
              .update(s.workspaceInvites)
              .set({ tokenHash: input.tokenHash, role: input.role, expiresAt: input.expiresAt })
              .where(eq(s.workspaceInvites.id, same.id))
              .returning()
            if (!row) throw new Error('Workspace invite write failed')
            return { kind: 'ok' as const, invite: invite(row), resent: true }
          }
          const used = (await activeSeats(tx)) + (await pendingSeats(tx, pendingFor))
          if (used >= workspace.maxUsers) return { kind: 'seat-limit' as const }
          const [row] = await tx
            .insert(s.workspaceInvites)
            .values({
              id: `inv_${randomUUID()}`,
              workspaceId,
              email: input.email,
              role: input.role,
              tokenHash: input.tokenHash,
              invitedBy: input.actorId,
              createdAt: input.at,
              expiresAt: input.expiresAt,
            })
            .returning()
          if (!row) throw new Error('Workspace invite write failed')
          await tx.insert(s.auditLog).values({
            id: randomUUID(),
            workspaceId,
            actorId: input.actorId,
            action: 'role_changed',
            targetType: 'workspace_invite',
            targetId: row.id,
            at: input.at,
            details: { operation: 'invited', role: input.role },
          })
          return { kind: 'ok' as const, invite: invite(row), resent: false }
        })
      },

      async revokeInvite(input: { inviteId: string; actorId: string; at: string }) {
        return db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          if (!(await canManage(tx, input.actorId))) return { kind: 'forbidden' as const }
          const [row] = await tx
            .update(s.workspaceInvites)
            .set({ revokedAt: input.at })
            .where(
              and(
                eq(s.workspaceInvites.workspaceId, workspaceId),
                eq(s.workspaceInvites.id, input.inviteId),
                isNull(s.workspaceInvites.acceptedAt),
                isNull(s.workspaceInvites.revokedAt),
              ),
            )
            .returning()
          if (!row) return { kind: 'missing' as const }
          await tx.insert(s.auditLog).values({
            id: randomUUID(),
            workspaceId,
            actorId: input.actorId,
            action: 'role_changed',
            targetType: 'workspace_invite',
            targetId: row.id,
            at: input.at,
            details: { operation: 'invite_revoked' },
          })
          return { kind: 'ok' as const, invite: invite(row) }
        })
      },

      async acceptInvite(input: { inviteId: string; userId: string; at: string }) {
        return db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          const [found] = await tx
            .select()
            .from(s.workspaceInvites)
            .where(
              and(
                eq(s.workspaceInvites.workspaceId, workspaceId),
                eq(s.workspaceInvites.id, input.inviteId),
              ),
            )
            .limit(1)
            .for('update')
          if (!found || !isInvitePending(invite(found), new Date(input.at)))
            return { kind: 'missing' as const }
          const [existing] = await tx
            .select()
            .from(s.workspaceMemberships)
            .where(whereMember(input.userId))
            .limit(1)
            .for('update')
          const markAccepted = () =>
            tx
              .update(s.workspaceInvites)
              .set({ acceptedAt: input.at, acceptedBy: input.userId })
              .where(eq(s.workspaceInvites.id, found.id))
          if (existing?.status === 'active') {
            await markAccepted()
            return { kind: 'ok' as const, membership: membership(existing), created: false }
          }
          const [workspace] = await tx
            .select({ maxUsers: s.workspaces.maxUsers })
            .from(s.workspaces)
            .where(eq(s.workspaces.id, workspaceId))
            .limit(1)
          if (!workspace) return { kind: 'missing' as const }
          // This invite's own seat is released by the join, so only the others still count.
          const others = and(
            eq(s.workspaceInvites.workspaceId, workspaceId),
            isNull(s.workspaceInvites.acceptedAt),
            isNull(s.workspaceInvites.revokedAt),
            gt(s.workspaceInvites.expiresAt, input.at),
            ne(s.workspaceInvites.id, found.id),
          )
          if ((await activeSeats(tx)) + (await pendingSeats(tx, others)) >= workspace.maxUsers)
            return { kind: 'seat-limit' as const }
          const [row] = await tx
            .insert(s.workspaceMemberships)
            .values({
              id: existing?.id ?? `mem_${randomUUID()}`,
              workspaceId,
              userId: input.userId,
              role: found.role,
              status: 'active',
              invitedAt: found.createdAt,
              joinedAt: input.at,
              createdAt: existing?.createdAt ?? input.at,
            })
            .onConflictDoUpdate({
              target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
              set: {
                role: found.role,
                status: 'active',
                invitedAt: found.createdAt,
                joinedAt: input.at,
              },
            })
            .returning()
          if (!row) throw new Error('Team membership write failed')
          await markAccepted()
          await tx.insert(s.auditLog).values({
            id: randomUUID(),
            workspaceId,
            actorId: input.userId,
            action: 'role_changed',
            targetType: 'workspace_member',
            targetId: input.userId,
            at: input.at,
            details: { operation: 'invite_accepted', role: found.role, inviteId: found.id },
          })
          return { kind: 'ok' as const, membership: membership(row), created: !existing }
        })
      },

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
          // Pending invites hold their seats, so a direct add cannot take one of them; an invite
          // to this person's own address is the seat they take, and the add closes it.
          const [target] = await tx
            .select({ email: s.users.email })
            .from(s.users)
            .where(eq(s.users.id, input.userId))
            .limit(1)
          const pendingFor = and(
            eq(s.workspaceInvites.workspaceId, workspaceId),
            isNull(s.workspaceInvites.acceptedAt),
            isNull(s.workspaceInvites.revokedAt),
            gt(s.workspaceInvites.expiresAt, input.at),
          )
          const ownInvite = target ? eq(s.workspaceInvites.email, target.email) : undefined
          const others = target
            ? and(pendingFor, ne(s.workspaceInvites.email, target.email))
            : pendingFor
          if ((await activeSeats(tx)) + (await pendingSeats(tx, others)) >= workspace.maxUsers)
            return { kind: 'seat-limit' as const }
          if (ownInvite)
            await tx
              .update(s.workspaceInvites)
              .set({ acceptedAt: input.at, acceptedBy: input.userId })
              .where(and(pendingFor, ownInvite))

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
