import { createHash, randomBytes } from 'node:crypto'
import { normalizeEmail, type AuthService, type AuthStore } from '@aera/auth'
import {
  isInvitePending,
  workspaceRoleHasPermission,
  type WorkspaceInvite,
  type WorkspaceMembership,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { inviteMessage, type InviteTransport } from './invite-email'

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

export type InviteMutationResult =
  | { kind: 'ok'; invite: WorkspaceInvite; resent: boolean }
  | { kind: 'seat-limit' }
  | { kind: 'forbidden' }

export type TeamWorkspaceRepository = WorkspaceRepository & {
  listTeamMemberships(): Promise<WorkspaceMembership[]>
  listInvites(): Promise<WorkspaceInvite[]>
  /** A pending invite for the same email is re-sent: new token, new expiry, same seat. */
  createInvite(input: {
    email: string
    role: Exclude<WorkspaceRole, 'owner'>
    tokenHash: string
    actorId: string
    at: string
    expiresAt: string
  }): Promise<InviteMutationResult>
  revokeInvite(input: {
    inviteId: string
    actorId: string
    at: string
  }): Promise<{ kind: 'ok'; invite: WorkspaceInvite } | { kind: 'missing' } | { kind: 'forbidden' }>
  /** Joins the invited user and closes the invite in one write. */
  acceptInvite(input: { inviteId: string; userId: string; at: string }): Promise<TeamMutationResult>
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
  findInviteByTokenHash(tokenHash: string): Promise<WorkspaceInvite | undefined>
}

/** Invites by email; without it adding someone who has no account stays USER_NOT_FOUND. */
export type TeamInviteDeps = {
  send: InviteTransport
  /** Site origin the invite link opens (`/invite?token=`). */
  baseUrl: string
  ttlMs?: number
}

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

const tokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex')

function inviteDto(invite: WorkspaceInvite) {
  return {
    inviteId: invite.id,
    workspaceId: invite.workspaceId,
    email: invite.email,
    role: invite.role,
    status: 'invited' as const,
    invitedAt: invite.createdAt,
    expiresAt: invite.expiresAt,
  }
}

type TeamRouteDeps = {
  auth: AuthService
  store: TeamTenantStore
  profiles: ProfileDirectory
  invites?: TeamInviteDeps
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

const invalidInvite = () => new HttpError(404, 'INVITE_INVALID', 'errors.notFound')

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
    const at = now()
    const invites = (await repo.listInvites())
      .filter((invite) => isInvitePending(invite, at))
      .map(inviteDto)
    return c.json({
      members,
      invites,
      seats: { used, pending: invites.length, max: workspace.entitlements.maxUsers },
    })
  })

  app.post('/workspaces/:workspaceId/members', async (c) => {
    const { repo, actorId, workspace } = await workspaceAccess(c, 'members.manage')
    const body = await jsonObject(c)
    const email = normalizeEmail(stringField(body, 'email', { max: 254 })!)
    const role = roleField(body)
    const user = await deps.profiles.findUserByEmail(email)
    if (!user && deps.invites) {
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { email: 'INVALID' })
      const invites = deps.invites
      const token = randomBytes(32).toString('base64url')
      const at = now()
      const result = await repo.createInvite({
        email,
        role,
        tokenHash: tokenHash(token),
        actorId,
        at: at.toISOString(),
        expiresAt: new Date(at.getTime() + (invites.ttlMs ?? INVITE_TTL_MS)).toISOString(),
      })
      if (result.kind !== 'ok') throwMutation(result)
      const inviter = await deps.profiles.getUser(actorId)
      try {
        await invites.send(
          inviteMessage(
            {
              email,
              token,
              role,
              workspaceName: workspace.name,
              inviterName: inviter?.displayName || inviter?.email || 'Владелец компании',
              expiresAt: result.invite.expiresAt,
            },
            invites.baseUrl,
          ),
        )
      } catch {
        // An invite nobody received must not hold a seat.
        await repo.revokeInvite({ inviteId: result.invite.id, actorId, at: now().toISOString() })
        throw new HttpError(502, 'INVITE_DELIVERY_FAILED', 'errors.generic')
      }
      return c.json({ invite: inviteDto(result.invite), resent: result.resent }, 202)
    }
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

  app.delete('/workspaces/:workspaceId/invites/:inviteId', async (c) => {
    const { repo, actorId } = await workspaceAccess(c, 'members.manage')
    const result = await repo.revokeInvite({
      inviteId: c.req.param('inviteId'),
      actorId,
      at: now().toISOString(),
    })
    if (result.kind === 'forbidden') throwMutation(result)
    if (result.kind === 'missing') throw invalidInvite()
    return c.body(null, 204)
  })

  /** The invited person, signed in with the invited address, joins the workspace. */
  app.post('/invites/accept', async (c) => {
    const userId = await requireUser(c)
    const body = await jsonObject(c)
    const token = stringField(body, 'token', { max: 128 })!
    const invite = await deps.store.findInviteByTokenHash(tokenHash(token))
    const at = now()
    if (!invite || !isInvitePending(invite, at)) throw invalidInvite()
    const user = await deps.profiles.getUser(userId)
    if (!user || user.disabled) throw invalidInvite()
    if (normalizeEmail(user.email) !== invite.email)
      throw new HttpError(403, 'INVITE_EMAIL_MISMATCH', 'errors.forbidden')
    const repo = await deps.store.forWorkspace(invite.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') throw invalidInvite()
    const result = await repo.acceptInvite({
      inviteId: invite.id,
      userId,
      at: at.toISOString(),
    })
    if (result.kind === 'missing') throw invalidInvite()
    if (result.kind !== 'ok') throwMutation(result)
    return c.json({
      workspaceId: invite.workspaceId,
      workspaceName: workspace.name,
      role: result.membership.role,
    })
  })
}
