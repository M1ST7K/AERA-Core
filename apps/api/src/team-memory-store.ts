import {
  workspaceRoleHasPermission,
  type WorkspaceMembershipInput,
  type WorkspaceRole,
} from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type {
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
        if (operation === 'add' && (await activeSeatUsage()) >= workspace.entitlements.maxUsers)
          return { kind: 'seat-limit' }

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
