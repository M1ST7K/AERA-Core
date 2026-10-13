import type { AuthService } from '@aera/auth'
import type { TeamDto } from '@aera/contracts/team'
import {
  workspaceRoleHasPermission,
  type WorkspaceMembership,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'

export interface TeamMembershipReader {
  listWorkspaceMemberships(workspaceId: string): Promise<WorkspaceMembership[]>
}

export type TeamRouteDeps = {
  auth: AuthService
  store: TenantStore
  team?: TeamMembershipReader
}

/**
 * Workspace/account administration read surface. It intentionally has no commercial-access
 * dependency: tenant authority and members.read RBAC are resolved before any roster read.
 */
export function registerTeamRoutes(app: Hono<Env>, deps: TeamRouteDeps): void {
  const requireTeamRead = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'members.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return workspace
  }

  app.get('/workspaces/:workspaceId/team', async (c) => {
    const workspace = await requireTeamRead(c)
    if (!deps.team) throw new HttpError(503, 'TEAM_UNAVAILABLE', 'errors.teamUnavailable')

    const memberships = await deps.team.listWorkspaceMemberships(workspace.id)
    if (memberships.some((membership) => membership.workspaceId !== workspace.id))
      throw new HttpError(503, 'TEAM_UNAVAILABLE', 'errors.teamUnavailable')

    const members = await Promise.all(
      memberships.map(async (membership) => {
        const identity = await deps.auth.store.getUser(membership.userId)
        return {
          membershipId: membership.id,
          userId: membership.userId,
          role: membership.role,
          status: membership.status,
          invitedAt: membership.invitedAt,
          joinedAt: membership.joinedAt,
          createdAt: membership.createdAt,
          identity: identity
            ? {
                email: identity.email,
                displayName: identity.displayName,
              }
            : null,
        }
      }),
    )

    const counts: TeamDto['counts'] = {
      total: members.length,
      active: members.filter((member) => member.status === 'active').length,
      invited: members.filter((member) => member.status === 'invited').length,
      suspended: members.filter((member) => member.status === 'suspended').length,
    }

    return c.json<TeamDto>({
      workspaceId: workspace.id,
      maxUsers: workspace.entitlements.maxUsers,
      counts,
      members,
    })
  })
}
