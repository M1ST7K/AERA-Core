import { randomUUID } from 'node:crypto'
import { normalizeEmail, type AuthService, type AuthStore } from '@aera/auth'
import {
  workspaceRoleHasPermission,
  type WorkspaceMembership,
  type WorkspaceMembershipStatus,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'

export type TeamDirectoryUser = {
  id: string
  email: string
  displayName: string
}

export type TeamDirectoryMember = TeamDirectoryUser & {
  membershipId: string
  workspaceId: string
  userId: string
  role: WorkspaceRole
  status: WorkspaceMembershipStatus
  invitedAt: string | null
  joinedAt: string | null
  createdAt: string
}

export type TeamDirectory = {
  findUserByEmail(email: string): Promise<TeamDirectoryUser | undefined>
  updateDisplayName(userId: string, displayName: string): Promise<TeamDirectoryUser | undefined>
  listWorkspaceMembers(workspaceId: string): Promise<TeamDirectoryMember[]>
  upsertWorkspaceMember(input: {
    workspaceId: string
    userId: string
    role: Exclude<WorkspaceRole, 'owner'>
    status: WorkspaceMembershipStatus
  }): Promise<TeamDirectoryMember>
}

type MutableMemoryAuthStore = AuthStore & {
  updateDisplayName?: (userId: string, displayName: string) => Promise<TeamDirectoryUser | undefined>
}

/** Demo/test adapter. Production uses DrizzleTeamDirectory. */
export class MemoryTeamDirectory implements TeamDirectory {
  private readonly memberships = new Map<string, WorkspaceMembership>()

  constructor(
    private readonly authStore: AuthStore,
    private readonly tenantStore: TenantStore,
  ) {}

  seedMemberships(items: readonly WorkspaceMembership[]) {
    for (const item of items) this.memberships.set(`${item.workspaceId}:${item.userId}`, { ...item })
  }

  async findUserByEmail(email: string): Promise<TeamDirectoryUser | undefined> {
    const user = await this.authStore.findUserByEmail(normalizeEmail(email))
    return user && !user.disabledAt
      ? { id: user.id, email: user.email, displayName: user.displayName }
      : undefined
  }

  async updateDisplayName(userId: string, displayName: string): Promise<TeamDirectoryUser | undefined> {
    const mutable = this.authStore as MutableMemoryAuthStore
    if (!mutable.updateDisplayName) return undefined
    const user = await mutable.updateDisplayName(userId, displayName)
    return user ? { id: user.id, email: user.email, displayName: user.displayName } : undefined
  }

  async listWorkspaceMembers(workspaceId: string): Promise<TeamDirectoryMember[]> {
    const items = [...this.memberships.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.userId.localeCompare(b.userId))
    const result: TeamDirectoryMember[] = []
    for (const membership of items) {
      const user = await this.authStore.getUser(membership.userId)
      if (!user) continue
      result.push({
        membershipId: membership.id,
        workspaceId,
        userId: membership.userId,
        role: membership.role,
        status: membership.status,
        invitedAt: membership.invitedAt,
        joinedAt: membership.joinedAt,
        createdAt: membership.createdAt,
        id: user.id,
        email: user.email,
        displayName: user.displayName,
      })
    }
    return result
  }

  async upsertWorkspaceMember(input: {
    workspaceId: string
    userId: string
    role: Exclude<WorkspaceRole, 'owner'>
    status: WorkspaceMembershipStatus
  }): Promise<TeamDirectoryMember> {
    const key = `${input.workspaceId}:${input.userId}`
    const current = this.memberships.get(key)
    const at = new Date().toISOString()
    const membership: WorkspaceMembership = {
      id: current?.id ?? `mem_${randomUUID()}`,
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      status: input.status,
      invitedAt: current?.invitedAt ?? null,
      joinedAt: current?.joinedAt ?? (input.status === 'active' ? at : null),
      createdAt: current?.createdAt ?? at,
    }
    this.memberships.set(key, membership)
    await this.tenantStore.addMembership(membership)
    const user = await this.authStore.getUser(input.userId)
    if (!user) throw new Error('Team member user disappeared')
    return {
      membershipId: membership.id,
      workspaceId: membership.workspaceId,
      userId: membership.userId,
      role: membership.role,
      status: membership.status,
      invitedAt: membership.invitedAt,
      joinedAt: membership.joinedAt,
      createdAt: membership.createdAt,
      id: user.id,
      email: user.email,
      displayName: user.displayName,
    }
  }
}

type TeamRouteDeps = {
  auth: AuthService
  store: TenantStore
  directory: TeamDirectory
  now?: () => Date
}

type WorkspaceAccess = {
  repo: WorkspaceRepository
  actorId: string
  role: WorkspaceRole
  workspace: Awaited<ReturnType<WorkspaceRepository['getWorkspace']>>
}

function roleField(body: Record<string, unknown>): Exclude<WorkspaceRole, 'owner'> {
  const role = stringField(body, 'role', { max: 16 })
  if (role !== 'admin' && role !== 'member') {
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { role: 'INVALID' })
  }
  return role
}

export function registerTeamRoutes(app: Hono<Env>, deps: TeamRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  const requireUser = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    return userId
  }

  const workspaceAccess = async (
    c: Context<Env>,
    permission: 'members.read' | 'members.manage',
  ): Promise<WorkspaceAccess> => {
    const actorId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(actorId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, actorId, role: membership.role, workspace }
  }

  app.patch('/me', async (c) => {
    const userId = await requireUser(c)
    const body = await jsonObject(c)
    const displayName = stringField(body, 'displayName', { max: 120 })!.trim()
    if (!displayName)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { displayName: 'REQUIRED' })
    const user = await deps.directory.updateDisplayName(userId, displayName)
    if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')
    return c.json({ user })
  })

  app.get('/workspaces/:workspaceId/members', async (c) => {
    const { workspace } = await workspaceAccess(c, 'members.read')
    const members = await deps.directory.listWorkspaceMembers(workspace.id)
    const used = members.filter((member) => member.status === 'active').length
    return c.json({
      members,
      seats: { used, max: workspace.entitlements.maxUsers },
    })
  })

  app.post('/workspaces/:workspaceId/members', async (c) => {
    const { repo, actorId, workspace } = await workspaceAccess(c, 'members.manage')
    const body = await jsonObject(c)
    const email = normalizeEmail(stringField(body, 'email', { max: 254 })!)
    const role = roleField(body)
    const user = await deps.directory.findUserByEmail(email)
    if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')

    const members = await deps.directory.listWorkspaceMembers(workspace.id)
    const existing = members.find((member) => member.userId === user.id)
    if (existing?.role === 'owner')
      throw new HttpError(409, 'OWNER_IMMUTABLE', 'errors.forbidden')
    if (existing?.status === 'active')
      throw new HttpError(409, 'MEMBER_EXISTS', 'errors.validation')
    const used = members.filter((member) => member.status === 'active').length
    if (used >= workspace.entitlements.maxUsers)
      throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')

    const member = await deps.directory.upsertWorkspaceMember({
      workspaceId: workspace.id,
      userId: user.id,
      role,
      status: 'active',
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'role_changed',
      targetType: 'workspace_member',
      targetId: user.id,
      at: now().toISOString(),
      details: { operation: existing ? 'reactivated' : 'added', role },
    })
    return c.json({ member }, existing ? 200 : 201)
  })

  app.patch('/workspaces/:workspaceId/members/:userId', async (c) => {
    const { repo, actorId, workspace } = await workspaceAccess(c, 'members.manage')
    const targetId = c.req.param('userId')
    if (targetId === actorId)
      throw new HttpError(409, 'SELF_MEMBER_MUTATION', 'errors.forbidden')
    const members = await deps.directory.listWorkspaceMembers(workspace.id)
    const target = members.find((member) => member.userId === targetId)
    if (!target) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    if (target.role === 'owner')
      throw new HttpError(409, 'OWNER_IMMUTABLE', 'errors.forbidden')
    const body = await jsonObject(c)
    const role = roleField(body)
    const member = await deps.directory.upsertWorkspaceMember({
      workspaceId: workspace.id,
      userId: target.userId,
      role,
      status: target.status,
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'role_changed',
      targetType: 'workspace_member',
      targetId: target.userId,
      at: now().toISOString(),
      details: { operation: 'role_updated', from: target.role, to: role },
    })
    return c.json({ member })
  })

  app.delete('/workspaces/:workspaceId/members/:userId', async (c) => {
    const { repo, actorId, workspace } = await workspaceAccess(c, 'members.manage')
    const targetId = c.req.param('userId')
    if (targetId === actorId)
      throw new HttpError(409, 'SELF_MEMBER_MUTATION', 'errors.forbidden')
    const members = await deps.directory.listWorkspaceMembers(workspace.id)
    const target = members.find((member) => member.userId === targetId)
    if (!target) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    if (target.role === 'owner')
      throw new HttpError(409, 'OWNER_IMMUTABLE', 'errors.forbidden')
    await deps.directory.upsertWorkspaceMember({
      workspaceId: workspace.id,
      userId: target.userId,
      role: target.role,
      status: 'suspended',
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'role_changed',
      targetType: 'workspace_member',
      targetId: target.userId,
      at: now().toISOString(),
      details: { operation: 'suspended', role: target.role },
    })
    return c.body(null, 204)
  })
}
