import { normalizeEmail, type AuthService, type AuthStore } from '@aera/auth'
import {
  workspaceRoleHasPermission,
  type WorkspaceMembership,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'

export type ProfileUser = {
  id: string
  email: string
  displayName: string
  disabled: boolean
}

export type ProfileDirectory = {
  findUserByEmail(email: string): Promise<ProfileUser | undefined>
  getUser(userId: string): Promise<ProfileUser | undefined>
  updateDisplayName(userId: string, displayName: string): Promise<ProfileUser | undefined>
}

type MutableAuthStore = AuthStore & {
  updateDisplayName?: (
    userId: string,
    displayName: string,
  ) => Promise<
    | {
        id: string
        email: string
        displayName: string
      }
    | undefined
  >
}

/** Demo/test profile adapter. Team memberships always remain in the canonical TenantStore. */
export class MemoryProfileDirectory implements ProfileDirectory {
  constructor(private readonly authStore: AuthStore) {}

  async findUserByEmail(email: string): Promise<ProfileUser | undefined> {
    const user = await this.authStore.findUserByEmail(normalizeEmail(email))
    return user && !user.disabledAt
      ? { id: user.id, email: user.email, displayName: user.displayName, disabled: false }
      : undefined
  }

  async getUser(userId: string): Promise<ProfileUser | undefined> {
    const user = await this.authStore.getUser(userId)
    return user
      ? {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          disabled: Boolean(user.disabledAt),
        }
      : undefined
  }

  async updateDisplayName(userId: string, displayName: string): Promise<ProfileUser | undefined> {
    const mutable = this.authStore as MutableAuthStore
    const user = await mutable.updateDisplayName?.(userId, displayName)
    return user
      ? { id: user.id, email: user.email, displayName: user.displayName, disabled: false }
      : undefined
  }
}

export type TeamMutationResult =
  | { kind: 'ok'; membership: WorkspaceMembership; created: boolean }
  | { kind: 'missing' }
  | { kind: 'owner' }
  | { kind: 'exists' }
  | { kind: 'seat-limit' }
  | { kind: 'forbidden' }

export type TeamWorkspaceRepository = WorkspaceRepository & {
  listTeamMemberships(): Promise<WorkspaceMembership[]>
  addTeamMember(input: {
    userId: string
    role: Exclude<WorkspaceRole, 'owner'>
    actorId: string
    at: string
  }): Promise<TeamMutationResult>
  changeTeamMemberRole(input: {
    userId: string
    role: Exclude<WorkspaceRole, 'owner'>
    actorId: string
    at: string
  }): Promise<TeamMutationResult>
  suspendTeamMember(input: {
    userId: string
    actorId: string
    at: string
  }): Promise<TeamMutationResult>
}

export type TeamTenantStore = Omit<TenantStore, 'forWorkspace'> & {
  forWorkspace(workspaceId: string): Promise<TeamWorkspaceRepository>
}

type TeamRouteDeps = {
  auth: AuthService
  store: TeamTenantStore
  profiles: ProfileDirectory
  now?: () => Date
}

type WorkspaceAccess = {
  repo: TeamWorkspaceRepository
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

async function memberDto(profiles: ProfileDirectory, membership: WorkspaceMembership) {
  const user = await profiles.getUser(membership.userId)
  if (!user) return null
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
    disabled: user.disabled,
  }
}

function throwMutation(result: Exclude<TeamMutationResult, { kind: 'ok' }>): never {
  if (result.kind === 'missing') throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
  if (result.kind === 'owner') throw new HttpError(409, 'OWNER_IMMUTABLE', 'errors.forbidden')
  if (result.kind === 'exists') throw new HttpError(409, 'MEMBER_EXISTS', 'errors.validation')
  if (result.kind === 'forbidden') throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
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
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        displayName: 'REQUIRED',
      })
    const user = await deps.profiles.updateDisplayName(userId, displayName)
    if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')
    return c.json({ user })
  })

  app.get('/workspaces/:workspaceId/members', async (c) => {
    const { repo, workspace } = await workspaceAccess(c, 'members.read')
    const memberships = await repo.listTeamMemberships()
    const members = (
      await Promise.all(memberships.map((item) => memberDto(deps.profiles, item)))
    ).filter((item): item is NonNullable<typeof item> => item !== null)
    const used = members.filter((member) => member.status === 'active' && !member.disabled).length
    return c.json({ members, seats: { used, max: workspace.entitlements.maxUsers } })
  })

  app.post('/workspaces/:workspaceId/members', async (c) => {
    const { repo, actorId } = await workspaceAccess(c, 'members.manage')
    const body = await jsonObject(c)
    const email = normalizeEmail(stringField(body, 'email', { max: 254 })!)
    const role = roleField(body)
    const user = await deps.profiles.findUserByEmail(email)
    if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')
    const result = await repo.addTeamMember({
      userId: user.id,
      role,
      actorId,
      at: now().toISOString(),
    })
    if (result.kind !== 'ok') throwMutation(result)
    const member = await memberDto(deps.profiles, result.membership)
    if (!member) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')
    return c.json({ member }, result.created ? 201 : 200)
  })

  app.patch('/workspaces/:workspaceId/members/:userId', async (c) => {
    const { repo, actorId } = await workspaceAccess(c, 'members.manage')
    const targetId = c.req.param('userId')
    if (targetId === actorId) throw new HttpError(409, 'SELF_MEMBER_MUTATION', 'errors.forbidden')
    const body = await jsonObject(c)
    const role = roleField(body)
    const result = await repo.changeTeamMemberRole({
      userId: targetId,
      role,
      actorId,
      at: now().toISOString(),
    })
    if (result.kind !== 'ok') throwMutation(result)
    const member = await memberDto(deps.profiles, result.membership)
    if (!member) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')
    return c.json({ member })
  })

  app.delete('/workspaces/:workspaceId/members/:userId', async (c) => {
    const { repo, actorId } = await workspaceAccess(c, 'members.manage')
    const targetId = c.req.param('userId')
    if (targetId === actorId) throw new HttpError(409, 'SELF_MEMBER_MUTATION', 'errors.forbidden')
    const result = await repo.suspendTeamMember({
      userId: targetId,
      actorId,
      at: now().toISOString(),
    })
    if (result.kind !== 'ok') throwMutation(result)
    return c.body(null, 204)
  })
}
