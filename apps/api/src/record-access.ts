import { randomUUID } from 'node:crypto'
import type { AccessPolicyRepository, AccessPolicyStore } from '@aera/db'
import {
  ACCESS_SCOPES,
  PERMISSION_SET_LIMITS,
  RECORD_ACTIONS,
  ROLE_DEFAULT_GRANTS,
  SYSTEM_RECORD_OBJECTS,
  explainAccess,
  isRecordObjectType,
  parseAccessGrants,
  resolveScope,
  teammatesOf,
  workspaceRoleHasPermission,
  type AccessActor,
  type AccessTeam,
  type RecordPermissionSet,
  type RecordAction,
  type RecordObjectType,
  type TeamDirectory,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { AuthService } from '@aera/auth'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import type { TeamTenantStore, TeamWorkspaceRepository } from './team'

type RecordAccessDeps = {
  auth: AuthService
  store: TeamTenantStore
  policies: AccessPolicyStore
  now?: () => Date
}

type Access = {
  repo: TeamWorkspaceRepository
  policy: AccessPolicyRepository
  workspaceId: string
  actorId: string
  role: WorkspaceRole
}

const invalid = (field: string, code = 'INVALID'): never => {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}

function nameField(body: Record<string, unknown>): string {
  const name = stringField(body, 'name', { max: PERMISSION_SET_LIMITS.maxNameLength })!.trim()
  if (!name) invalid('name', 'REQUIRED')
  return name
}

/**
 * The actor a record endpoint authorizes. CRM, custom objects and datasets call this once per
 * request and pass the result to `decideRecordAccess` / `recordListFilter` from the domain.
 */
export async function loadAccessActor(
  policy: AccessPolicyRepository,
  userId: string,
  role: WorkspaceRole,
): Promise<{ actor: AccessActor; teams: TeamDirectory }> {
  const [teams, sets, assignments] = await Promise.all([
    policy.listTeams(),
    policy.listRecordPermissionSets(),
    policy.listAssignments(),
  ])
  const assigned = assignments.find((item) => item.userId === userId)
  const permissionSet =
    role === 'owner' || !assigned
      ? null
      : (sets.find((set) => set.id === assigned.permissionSetId) ?? null)
  return {
    actor: {
      userId,
      role,
      teamIds: teams.filter((team) => team.memberUserIds.includes(userId)).map((team) => team.id),
      permissionSet,
    },
    teams: teammatesOf(userId, teams),
  }
}

/** Objects the cabinet shows in the matrix: built-in ones plus custom objects named in any set. */
function objectsIn(sets: readonly RecordPermissionSet[]): RecordObjectType[] {
  const custom = new Set<RecordObjectType>()
  for (const set of sets)
    for (const key of Object.keys(set.grants))
      if (key !== '*' && isRecordObjectType(key) && key.startsWith('custom:')) custom.add(key)
  return [...SYSTEM_RECORD_OBJECTS, ...[...custom].sort()]
}

const teamDto = (team: AccessTeam, active: ReadonlySet<string>) => ({
  teamId: team.id,
  name: team.name,
  memberUserIds: team.memberUserIds.filter((id) => active.has(id)),
  updatedAt: team.updatedAt,
})

const setDto = (set: RecordPermissionSet, assignedCount: number) => ({
  permissionSetId: set.id,
  name: set.name,
  description: set.description,
  grants: set.grants,
  assignedCount,
  updatedAt: set.updatedAt,
})

export function registerRecordAccessRoutes(app: Hono<Env>, deps: RecordAccessDeps): void {
  const now = deps.now ?? (() => new Date())

  const access = async (c: Context<Env>, permission: WorkspacePermission): Promise<Access> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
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
    return {
      repo,
      policy: deps.policies.forWorkspace(workspaceId),
      workspaceId,
      actorId: userId,
      role: membership.role,
    }
  }

  const activeMembers = async (repo: TeamWorkspaceRepository) =>
    (await repo.listTeamMemberships()).filter((item) => item.status === 'active')

  const audit = (
    a: Access,
    action: 'access_team_changed' | 'permission_set_changed' | 'access_assignment_changed',
    targetType: string,
    targetId: string,
    details: Record<string, string | number | boolean | null>,
  ) =>
    a.repo.appendAudit({
      id: randomUUID(),
      actorId: a.actorId,
      action,
      targetType,
      targetId,
      at: now().toISOString(),
      details,
    })

  const memberIdsField = async (body: Record<string, unknown>, repo: TeamWorkspaceRepository) => {
    const raw = body['memberUserIds']
    if (raw === undefined) return []
    if (!Array.isArray(raw) || raw.length > PERMISSION_SET_LIMITS.maxTeamMembers)
      invalid('memberUserIds')
    const active = new Set((await activeMembers(repo)).map((m) => m.userId))
    const ids = (raw as unknown[]).map((id) => {
      if (typeof id !== 'string' || !active.has(id)) invalid('memberUserIds', 'NOT_A_MEMBER')
      return id as string
    })
    return [...new Set(ids)].sort()
  }

  const grantsField = (body: Record<string, unknown>) => {
    const parsed = parseAccessGrants(body['grants'])
    if (!parsed.ok)
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'errors.validation',
        Object.fromEntries(parsed.issues.map((issue) => [issue.field, issue.code])),
      )
    return parsed.grants
  }

  app.get('/workspaces/:workspaceId/access', async (c) => {
    const a = await access(c, 'members.read')
    const [teams, sets, assignments, members] = await Promise.all([
      a.policy.listTeams(),
      a.policy.listRecordPermissionSets(),
      a.policy.listAssignments(),
      activeMembers(a.repo),
    ])
    const active = new Set(members.map((m) => m.userId))
    return c.json({
      objects: objectsIn(sets),
      actions: RECORD_ACTIONS,
      scopes: ACCESS_SCOPES,
      roleDefaults: ROLE_DEFAULT_GRANTS,
      teams: teams.map((team) => teamDto(team, active)),
      permissionSets: sets.map((set) =>
        setDto(
          set,
          assignments.filter((x) => x.permissionSetId === set.id && active.has(x.userId)).length,
        ),
      ),
      assignments: assignments
        .filter((x) => active.has(x.userId))
        .map((x) => ({
          userId: x.userId,
          permissionSetId: x.permissionSetId,
          assignedAt: x.assignedAt,
        })),
      canManageTeams: workspaceRoleHasPermission(a.role, 'access.manage'),
      canManagePermissionSets: workspaceRoleHasPermission(a.role, 'access.manage'),
    })
  })

  /** What the signed-in member reaches, for the cabinet to hide actions it would refuse anyway. */
  app.get('/workspaces/:workspaceId/access/me', async (c) => {
    const a = await access(c, 'workspace.read')
    const { actor } = await loadAccessActor(a.policy, a.actorId, a.role)
    const sets = actor.permissionSet ? [actor.permissionSet] : []
    const grants = Object.fromEntries(
      objectsIn(sets).map((objectType) => [
        objectType,
        Object.fromEntries(
          RECORD_ACTIONS.map((action) => {
            const resolved = resolveScope(actor, objectType, action)
            return [action, { scope: resolved.scope, source: resolved.source }]
          }),
        ),
      ]),
    )
    return c.json({
      userId: actor.userId,
      role: actor.role,
      permissionSet: actor.permissionSet
        ? { permissionSetId: actor.permissionSet.id, name: actor.permissionSet.name }
        : null,
      teamIds: actor.teamIds,
      grants,
    })
  })

  /** Why a member can or cannot do something, and who can. Members may ask only about themselves. */
  app.get('/workspaces/:workspaceId/access/explain', async (c) => {
    const a = await access(c, 'workspace.read')
    const userId = c.req.query('userId') ?? a.actorId
    if (userId !== a.actorId && !workspaceRoleHasPermission(a.role, 'members.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const objectType = c.req.query('objectType') ?? ''
    const action = c.req.query('action') ?? ''
    if (!isRecordObjectType(objectType)) invalid('objectType')
    if (!(RECORD_ACTIONS as readonly string[]).includes(action)) invalid('action')
    const member = (await activeMembers(a.repo)).find((m) => m.userId === userId)
    if (!member) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    const { actor } = await loadAccessActor(a.policy, userId, member.role)
    const sets = await a.policy.listRecordPermissionSets()
    return c.json(
      explainAccess(actor, objectType as RecordObjectType, action as RecordAction, sets),
    )
  })

  app.post('/workspaces/:workspaceId/access/teams', async (c) => {
    const a = await access(c, 'access.manage')
    const body = await jsonObject(c)
    const name = nameField(body)
    const memberUserIds = await memberIdsField(body, a.repo)
    if ((await a.policy.listTeams()).length >= PERMISSION_SET_LIMITS.maxTeams)
      throw new HttpError(409, 'TEAM_LIMIT', 'errors.validation')
    const at = now().toISOString()
    const team: AccessTeam = {
      id: `team_${randomUUID()}`,
      workspaceId: a.workspaceId,
      name,
      memberUserIds,
      createdAt: at,
      updatedAt: at,
    }
    if ((await a.policy.saveTeam(team)) === 'name_taken')
      throw new HttpError(409, 'NAME_TAKEN', 'errors.validation', { name: 'TAKEN' })
    await audit(a, 'access_team_changed', 'access_team', team.id, {
      change: 'created',
      members: memberUserIds.length,
    })
    return c.json({ team: teamDto(team, new Set(memberUserIds)) }, 201)
  })

  app.patch('/workspaces/:workspaceId/access/teams/:teamId', async (c) => {
    const a = await access(c, 'access.manage')
    const body = await jsonObject(c)
    const existing = (await a.policy.listTeams()).find((team) => team.id === c.req.param('teamId'))
    if (!existing) throw new HttpError(404, 'TEAM_NOT_FOUND', 'errors.notFound')
    const team: AccessTeam = {
      ...existing,
      name: body['name'] === undefined ? existing.name : nameField(body),
      memberUserIds:
        body['memberUserIds'] === undefined
          ? existing.memberUserIds
          : await memberIdsField(body, a.repo),
      updatedAt: now().toISOString(),
    }
    if ((await a.policy.saveTeam(team)) === 'name_taken')
      throw new HttpError(409, 'NAME_TAKEN', 'errors.validation', { name: 'TAKEN' })
    await audit(a, 'access_team_changed', 'access_team', team.id, {
      change: 'updated',
      renamed: team.name !== existing.name,
      membersBefore: existing.memberUserIds.length,
      membersAfter: team.memberUserIds.length,
    })
    const active = new Set((await activeMembers(a.repo)).map((m) => m.userId))
    return c.json({ team: teamDto(team, active) })
  })

  app.delete('/workspaces/:workspaceId/access/teams/:teamId', async (c) => {
    const a = await access(c, 'access.manage')
    const teamId = c.req.param('teamId')
    if ((await a.policy.deleteTeam(teamId)) === 'missing')
      throw new HttpError(404, 'TEAM_NOT_FOUND', 'errors.notFound')
    await audit(a, 'access_team_changed', 'access_team', teamId, { change: 'deleted' })
    return c.body(null, 204)
  })

  app.post('/workspaces/:workspaceId/access/permission-sets', async (c) => {
    const a = await access(c, 'access.manage')
    const body = await jsonObject(c)
    const name = nameField(body)
    const description =
      stringField(body, 'description', {
        max: PERMISSION_SET_LIMITS.maxDescriptionLength,
        optional: true,
      })?.trim() ?? ''
    const grants = grantsField(body)
    if ((await a.policy.listRecordPermissionSets()).length >= PERMISSION_SET_LIMITS.maxSets)
      throw new HttpError(409, 'PERMISSION_SET_LIMIT', 'errors.validation')
    const at = now().toISOString()
    const set: RecordPermissionSet = {
      id: `pset_${randomUUID()}`,
      workspaceId: a.workspaceId,
      name,
      description,
      grants,
      createdAt: at,
      updatedAt: at,
    }
    if ((await a.policy.saveRecordPermissionSet(set)) === 'name_taken')
      throw new HttpError(409, 'NAME_TAKEN', 'errors.validation', { name: 'TAKEN' })
    await audit(a, 'permission_set_changed', 'permission_set', set.id, {
      change: 'created',
      grants: JSON.stringify(grants),
    })
    return c.json({ permissionSet: setDto(set, 0) }, 201)
  })

  app.patch('/workspaces/:workspaceId/access/permission-sets/:setId', async (c) => {
    const a = await access(c, 'access.manage')
    const body = await jsonObject(c)
    const existing = (await a.policy.listRecordPermissionSets()).find(
      (set) => set.id === c.req.param('setId'),
    )
    if (!existing) throw new HttpError(404, 'PERMISSION_SET_NOT_FOUND', 'errors.notFound')
    const set: RecordPermissionSet = {
      ...existing,
      name: body['name'] === undefined ? existing.name : nameField(body),
      description:
        body['description'] === undefined
          ? existing.description
          : stringField(body, 'description', {
              max: PERMISSION_SET_LIMITS.maxDescriptionLength,
            })!.trim(),
      grants: body['grants'] === undefined ? existing.grants : grantsField(body),
      updatedAt: now().toISOString(),
    }
    if ((await a.policy.saveRecordPermissionSet(set)) === 'name_taken')
      throw new HttpError(409, 'NAME_TAKEN', 'errors.validation', { name: 'TAKEN' })
    // Before/after of the grants is the evidence of who widened or narrowed access, and when.
    await audit(a, 'permission_set_changed', 'permission_set', set.id, {
      change: 'updated',
      grantsBefore: JSON.stringify(existing.grants),
      grantsAfter: JSON.stringify(set.grants),
    })
    const assigned = (await a.policy.listAssignments()).filter(
      (x) => x.permissionSetId === set.id,
    ).length
    return c.json({ permissionSet: setDto(set, assigned) })
  })

  app.delete('/workspaces/:workspaceId/access/permission-sets/:setId', async (c) => {
    const a = await access(c, 'access.manage')
    const setId = c.req.param('setId')
    const result = await a.policy.deleteRecordPermissionSet(setId)
    if (result === 'missing')
      throw new HttpError(404, 'PERMISSION_SET_NOT_FOUND', 'errors.notFound')
    if (result === 'in_use') throw new HttpError(409, 'PERMISSION_SET_IN_USE', 'errors.validation')
    await audit(a, 'permission_set_changed', 'permission_set', setId, { change: 'deleted' })
    return c.body(null, 204)
  })

  app.put('/workspaces/:workspaceId/access/assignments/:userId', async (c) => {
    const a = await access(c, 'access.manage')
    const userId = c.req.param('userId')
    const body = await jsonObject(c)
    const raw = body['permissionSetId']
    if (raw !== null && typeof raw !== 'string') invalid('permissionSetId')
    const member = (await activeMembers(a.repo)).find((m) => m.userId === userId)
    if (!member) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    if (member.role === 'owner') throw new HttpError(409, 'OWNER_UNRESTRICTED', 'errors.validation')
    const before =
      (await a.policy.listAssignments()).find((x) => x.userId === userId)?.permissionSetId ?? null
    const at = now().toISOString()
    const result = await a.policy.setAssignment(
      userId,
      raw === null
        ? null
        : { permissionSetId: raw as string, assignedBy: a.actorId, assignedAt: at },
    )
    if (result === 'missing_set')
      throw new HttpError(404, 'PERMISSION_SET_NOT_FOUND', 'errors.notFound')
    await audit(a, 'access_assignment_changed', 'membership', userId, {
      before,
      after: raw as string | null,
    })
    return c.json({
      assignment: raw === null ? null : { userId, permissionSetId: raw, assignedAt: at },
    })
  })
}
