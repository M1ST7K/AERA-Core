import { randomUUID } from 'node:crypto'
import {
  isInvitePending,
  workspaceRoleHasPermission,
  type WorkspaceInvite,
  type WorkspaceMembershipInput,
  type WorkspaceRole,
} from '@aera/domain'
import { normalizeEmail } from '@aera/auth'
import { MemoryTenantStore } from '@aera/ingestion'
import type {
  InviteMutationResult,
  ProfileDirectory,
  TeamMutationResult,
  TeamWorkspaceRepository,
} from './team'

class Queue {
  private chain = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

/** Demo/test tenant store with the same workspace-bound team contract as PostgreSQL. */
export class TeamMemoryTenantStore extends MemoryTenantStore {
  private readonly workspaceUsers = new Map<string, Set<string>>()
  private readonly memberQueues = new Map<string, Queue>()
  private readonly invites = new Map<string, { invite: WorkspaceInvite; tokenHash: string }>()

  constructor(private readonly profiles: ProfileDirectory) {
    super()
  }

  private remember(workspaceId: string, userId: string) {
    const users = this.workspaceUsers.get(workspaceId) ?? new Set<string>()
    users.add(userId)
    this.workspaceUsers.set(workspaceId, users)
  }

  override async createOwnedWorkspace(
    workspace: Parameters<MemoryTenantStore['createOwnedWorkspace']>[0],
    ownerUserId: string,
  ) {
    await super.createOwnedWorkspace(workspace, ownerUserId)
    this.remember(workspace.id, ownerUserId)
  }

  override async addMembership(input: WorkspaceMembershipInput) {
    await super.addMembership(input)
    this.remember(input.workspaceId, input.userId)
  }

  override async forWorkspace(workspaceId: string): Promise<TeamWorkspaceRepository> {
    const base = await super.forWorkspace(workspaceId)
    const queue = this.memberQueues.get(workspaceId) ?? new Queue()
    this.memberQueues.set(workspaceId, queue)
    const store = this

    const list = async () => {
      const users = [...(store.workspaceUsers.get(workspaceId) ?? [])]
      const memberships = await Promise.all(users.map((userId) => store.listMemberships(userId)))
      return memberships.flat().filter((item) => item.workspaceId === workspaceId)
    }

    const activeSeatUsage = async () => {
      const active = (await list()).filter((item) => item.status === 'active')
      const users = await Promise.all(active.map((item) => store.profiles.getUser(item.userId)))
      return users.filter((user) => user && !user.disabled).length
    }
    const ownInvites = () =>
      [...store.invites.values()].filter((item) => item.invite.workspaceId === workspaceId)
    const pendingSeats = (at: string, exceptId?: string) =>
      ownInvites().filter(
        (item) => item.invite.id !== exceptId && isInvitePending(item.invite, new Date(at)),
      ).length
    const ownPendingFor = (email: string | undefined, at: string) =>
      email
        ? ownInvites().filter(
            (item) =>
              item.invite.email === normalizeEmail(email) &&
              isInvitePending(item.invite, new Date(at)),
          )
        : []
    const canManage = async (actorId: string) => {
      const actor = (await list()).find((item) => item.userId === actorId)
      return Boolean(
        actor &&
        actor.status === 'active' &&
        workspaceRoleHasPermission(actor.role, 'members.manage'),
      )
    }

    const createInvite = (input: {
      email: string
      role: 'admin' | 'member'
      tokenHash: string
      actorId: string
      at: string
      expiresAt: string
    }): Promise<InviteMutationResult> =>
      queue.run(async () => {
        if (!(await canManage(input.actorId))) return { kind: 'forbidden' }
        const same = ownInvites().find(
          (item) =>
            item.invite.email === input.email && isInvitePending(item.invite, new Date(input.at)),
        )
        if (same) {
          same.tokenHash = input.tokenHash
          same.invite = { ...same.invite, role: input.role, expiresAt: input.expiresAt }
          return { kind: 'ok', invite: structuredClone(same.invite), resent: true }
        }
        const workspace = await base.getWorkspace()
        if ((await activeSeatUsage()) + pendingSeats(input.at) >= workspace.entitlements.maxUsers)
          return { kind: 'seat-limit' }
        const invite: WorkspaceInvite = {
          id: `inv_${randomUUID()}`,
          workspaceId,
          email: input.email,
          role: input.role,
          invitedBy: input.actorId,
          createdAt: input.at,
          expiresAt: input.expiresAt,
          acceptedAt: null,
          revokedAt: null,
        }
        store.invites.set(invite.id, { invite, tokenHash: input.tokenHash })
        return { kind: 'ok', invite: structuredClone(invite), resent: false }
      })

    const revokeInvite = (input: { inviteId: string; actorId: string; at: string }) =>
      queue.run(async () => {
        if (!(await canManage(input.actorId))) return { kind: 'forbidden' as const }
        const found = store.invites.get(input.inviteId)
        if (!found || found.invite.workspaceId !== workspaceId) return { kind: 'missing' as const }
        if (found.invite.acceptedAt || found.invite.revokedAt) return { kind: 'missing' as const }
        found.invite = { ...found.invite, revokedAt: input.at }
        return { kind: 'ok' as const, invite: structuredClone(found.invite) }
      })

    const acceptInvite = (input: {
      inviteId: string
      userId: string
      at: string
    }): Promise<TeamMutationResult> =>
      queue.run(async () => {
        const found = store.invites.get(input.inviteId)
        if (
          !found ||
          found.invite.workspaceId !== workspaceId ||
          !isInvitePending(found.invite, new Date(input.at))
        )
          return { kind: 'missing' }
        const current = (await list()).find((item) => item.userId === input.userId)
        if (current?.status !== 'active') {
          const workspace = await base.getWorkspace()
          if (
            (await activeSeatUsage()) + pendingSeats(input.at, found.invite.id) >=
            workspace.entitlements.maxUsers
          )
            return { kind: 'seat-limit' }
          await store.addMembership({
            ...(current ?? {}),
            workspaceId,
            userId: input.userId,
            role: found.invite.role,
            status: 'active',
            invitedAt: found.invite.createdAt,
            joinedAt: input.at,
            ...(current ? {} : { createdAt: input.at }),
          })
        }
        found.invite = { ...found.invite, acceptedAt: input.at }
        const membership = (await store.listMemberships(input.userId)).find(
          (item) => item.workspaceId === workspaceId,
        )
        if (!membership) throw new Error('Team membership write failed')
        return { kind: 'ok', membership, created: !current }
      })

    const write = async (
      input: {
        userId: string
        role?: Exclude<WorkspaceRole, 'owner'>
        actorId: string
        at: string
      },
      operation: 'add' | 'role' | 'suspend',
    ): Promise<TeamMutationResult> =>
      queue.run(async () => {
        const actor = (await list()).find((item) => item.userId === input.actorId)
        if (
          !actor ||
          actor.status !== 'active' ||
          !workspaceRoleHasPermission(actor.role, 'members.manage')
        )
          return { kind: 'forbidden' }

        const current = (await list()).find((item) => item.userId === input.userId)
        if (!current && operation !== 'add') return { kind: 'missing' }
        if (current?.role === 'owner') return { kind: 'owner' }
        if (operation === 'add' && current?.status === 'active') return { kind: 'exists' }
        const workspace = await base.getWorkspace()
        // An invite to this person's own address is the seat a direct add takes; the add closes it.
        const email =
          operation === 'add' ? (await store.profiles.getUser(input.userId))?.email : undefined
        const ownInvites = ownPendingFor(email, input.at)
        if (
          operation === 'add' &&
          (await activeSeatUsage()) + pendingSeats(input.at) - ownInvites.length >=
            workspace.entitlements.maxUsers
        )
          return { kind: 'seat-limit' }
        for (const item of ownInvites) item.invite = { ...item.invite, acceptedAt: input.at }

        const role = input.role ?? (current?.role as Exclude<WorkspaceRole, 'owner'>)
        const status =
          operation === 'suspend' ? 'suspended' : operation === 'role' ? current!.status : 'active'
        await store.addMembership({
          ...(current ?? { workspaceId, userId: input.userId, role }),
          workspaceId,
          userId: input.userId,
          role,
          status,
          ...(operation === 'add' && !current ? { joinedAt: input.at, createdAt: input.at } : {}),
        })
        await base.appendAudit({
          id: `audit_team_${input.userId}_${input.at}`,
          actorId: input.actorId,
          action: 'role_changed',
          targetType: 'workspace_member',
          targetId: input.userId,
          at: input.at,
          details:
            operation === 'role'
              ? { operation: 'role_updated', from: current!.role, to: role }
              : operation === 'suspend'
                ? { operation: 'suspended', role }
                : { operation: current ? 'reactivated' : 'added', role },
        })
        const membership = (await store.listMemberships(input.userId)).find(
          (item) => item.workspaceId === workspaceId,
        )
        if (!membership) throw new Error('Team membership write failed')
        return { kind: 'ok', membership, created: operation === 'add' && !current }
      })

    return Object.assign(base, {
      listTeamMemberships: list,
      listInvites: async () => ownInvites().map((item) => structuredClone(item.invite)),
      findInviteByTokenHash: async (tokenHash: string) => {
        const found = ownInvites().find((item) => item.tokenHash === tokenHash)
        return found ? structuredClone(found.invite) : undefined
      },
      createInvite,
      revokeInvite,
      acceptInvite,
      addTeamMember: (input: {
        userId: string
        role: 'admin' | 'member'
        actorId: string
        at: string
      }) => write(input, 'add'),
      changeTeamMemberRole: (input: {
        userId: string
        role: 'admin' | 'member'
        actorId: string
        at: string
      }) => write(input, 'role'),
      suspendTeamMember: (input: { userId: string; actorId: string; at: string }) =>
        write(input, 'suspend'),
    })
  }
}
