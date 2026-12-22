import type { AuthService } from '@aera/auth'
import {
  CRM_SORT_KEYS,
  type AccessPolicyStore,
  type CrmListQuery,
  type CrmSortKey,
  type CrmStore,
} from '@aera/db'
import {
  canAccessCrmRecord,
  crmDisplayName,
  isCrmObjectType,
  recordListFilter,
  workspaceRoleHasPermission,
  type CrmAction,
  type CrmActor,
  type CrmObjectType,
  type CrmRecord,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { Context, Hono } from 'hono'
import { CrmService } from './crm-service'
import { dealForecastV2Workspace } from './deal-forecast-native'
import { askOriginOf, bearer, HttpError, jsonObject, type Env } from './http'
import { loadAccessActor } from './record-access'
import type { ProfileDirectory, TeamTenantStore } from './team'

/**
 * Native CRM HTTP API (Major 3) under /workspaces/:workspaceId/crm. Membership, permission and
 * record access are resolved on the server for every call; the cabinet's guards are only hints.
 * Frozen (commercially blocked) workspaces are read-only through FROZEN_ROUTES in app.ts.
 */

type CrmRouteDeps = {
  auth: AuthService
  store: TeamTenantStore
  profiles: ProfileDirectory
  crm: CrmStore
  /** When present, list pages are limited to the actor's record scope before the cursor. */
  policies?: AccessPolicyStore
  now?: () => Date
  /** Pipelines the plan allows (Free: 1), or null without a limit. */
  pipelineLimit?: (workspaceId: string, at: Date) => Promise<number | null>
}

const PATH_TYPES: Record<string, CrmObjectType> = {
  contacts: 'contact',
  companies: 'company',
  deals: 'deal',
}

const typeFromPath = (segment: string | undefined): CrmObjectType => {
  const type = segment ? PATH_TYPES[segment] : undefined
  if (!type) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
  return type
}

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)

function versionField(body: Record<string, unknown>): number {
  const version = body.expectedVersion
  if (!Number.isInteger(version) || (version as number) < 1)
    throw invalid({ expectedVersion: 'REQUIRED' })
  return version as number
}

function listQuery(c: Context<Env>, type: CrmObjectType): CrmListQuery {
  const problems: Record<string, string> = {}
  const param = (key: string) => c.req.query(key)?.trim() || undefined
  const rawSort = param('sort') ?? '-updatedAt'
  const direction = rawSort.startsWith('-') ? 'desc' : 'asc'
  const sort = rawSort.replace(/^-/, '') as CrmSortKey
  if (
    !(CRM_SORT_KEYS as readonly string[]).includes(sort) ||
    (type !== 'deal' && (sort === 'amount' || sort === 'expectedCloseDate'))
  )
    problems.sort = 'INVALID'
  const rawLimit = param('limit')
  const limit = rawLimit === undefined ? 25 : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) problems.limit = 'INVALID'
  const q = param('q')
  if (q && q.length > 120) problems.q = 'INVALID'
  const owner = param('ownerUserId')
  const deleted = param('deleted')
  if (deleted && deleted !== 'only') problems.deleted = 'INVALID'
  const associatedType = param('associatedType')
  const associatedId = param('associatedId')
  if (
    Boolean(associatedType) !== Boolean(associatedId) ||
    (associatedType && !isCrmObjectType(associatedType))
  )
    problems.associatedType = 'INVALID'
  if (Object.keys(problems).length) throw invalid(problems)
  const tagId = param('tagId')
  const pipelineId = param('pipelineId')
  const stageId = param('stageId')
  const primaryCompanyId = param('companyId')
  const cursor = param('cursor')
  return {
    sort,
    direction,
    limit,
    ...(q ? { q } : {}),
    ...(owner ? { ownerUserId: owner === 'none' ? null : owner } : {}),
    ...(tagId ? { tagId } : {}),
    ...(pipelineId ? { pipelineId } : {}),
    ...(stageId ? { stageId } : {}),
    ...(primaryCompanyId ? { primaryCompanyId } : {}),
    ...(associatedType && associatedId
      ? { associatedWith: { type: associatedType, id: associatedId } }
      : {}),
    ...(deleted === 'only' ? { deleted: 'only' as const } : {}),
    ...(cursor ? { cursor } : {}),
  }
}

const recordDto = (record: CrmRecord) => ({ ...record, displayName: crmDisplayName(record) })

export function registerCrmRoutes(app: Hono<Env>, deps: CrmRouteDeps): CrmService {
  const members = async (workspaceId: string) => {
    const repo = await deps.store.forWorkspace(workspaceId)
    return (await repo.listTeamMemberships())
      .filter((membership) => membership.status === 'active')
      .map((membership) => membership.userId)
  }
  const service = new CrmService({
    store: deps.crm,
    members,
    workspace: async (workspaceId) => {
      const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
      return { baseCurrency: workspace.baseCurrency, locale: workspace.locale }
    },
    ...(deps.now ? { now: deps.now } : {}),
  })

  type Access = { workspaceId: string; role: WorkspaceRole; actor: CrmActor }

  const access = async (c: Context<Env>, permission: WorkspacePermission): Promise<Access> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    return { workspaceId, role: membership.role, actor: { userId, origin: 'user' } }
  }

  const requireRecordAccess = (
    role: WorkspaceRole,
    action: CrmAction,
    record?: { ownerUserId: string | null },
  ) => {
    if (!canAccessCrmRecord(role, action, record))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { action })
  }

  const base = '/workspaces/:workspaceId/crm'

  // --- Settings: pipelines, stages, properties, tags, owners --------------------------------

  app.get(`${base}/pipelines`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    return c.json({ pipelines: await service.listPipelines(workspaceId) })
  })

  app.post(`${base}/pipelines`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    // Over the plan's pipeline limit, existing pipelines stay; only a new one is refused.
    const limit = deps.pipelineLimit
      ? await deps.pipelineLimit(workspaceId, (deps.now ?? (() => new Date()))())
      : null
    if (limit !== null && (await service.listPipelines(workspaceId)).length >= limit)
      throw new HttpError(409, 'PLAN_LIMIT_PIPELINES', 'errors.limitReached', {
        limit: String(limit),
      })
    const pipeline = await service.createPipeline(workspaceId, await jsonObject(c), actor)
    return c.json({ pipeline }, 201)
  })

  app.patch(`${base}/pipelines/:pipelineId`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    const pipeline = await service.updatePipeline(
      workspaceId,
      c.req.param('pipelineId'),
      await jsonObject(c),
      actor,
    )
    return c.json({ pipeline })
  })

  app.post(`${base}/pipelines/:pipelineId/stages`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    const stage = await service.createStage(
      workspaceId,
      c.req.param('pipelineId'),
      await jsonObject(c),
      actor,
    )
    return c.json({ stage }, 201)
  })

  app.patch(`${base}/pipelines/:pipelineId/stages/:stageId`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    const stage = await service.updateStage(
      workspaceId,
      c.req.param('pipelineId'),
      c.req.param('stageId'),
      await jsonObject(c),
      actor,
    )
    return c.json({ stage })
  })

  app.delete(`${base}/pipelines/:pipelineId/stages/:stageId`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    await service.deleteStage(workspaceId, c.req.param('pipelineId'), c.req.param('stageId'), actor)
    return c.body(null, 204)
  })

  app.get(`${base}/properties`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    const objectType = c.req.query('objectType')
    if (objectType && !/^(contact|company|deal|custom:[a-z][a-z0-9_]{0,63})$/.test(objectType))
      throw invalid({ objectType: 'INVALID' })
    return c.json({ properties: await deps.crm.listProperties(workspaceId, objectType) })
  })

  app.post(`${base}/properties`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    const property = await service.createProperty(workspaceId, await jsonObject(c), actor)
    return c.json({ property }, 201)
  })

  app.patch(`${base}/properties/:propertyId`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.settings')
    const property = await service.updateProperty(
      workspaceId,
      c.req.param('propertyId'),
      await jsonObject(c),
      actor,
    )
    return c.json({ property })
  })

  app.get(`${base}/tags`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    return c.json({ tags: await deps.crm.listTags(workspaceId) })
  })

  // Tagging is everyday record work, so creating a tag needs write access, not settings.
  app.post(`${base}/tags`, async (c) => {
    const { workspaceId, actor } = await access(c, 'crm.write')
    const tag = await service.createTag(workspaceId, await jsonObject(c), actor)
    return c.json({ tag }, 201)
  })

  /** People a record can be assigned to; members cannot read the team page itself. */
  app.get(`${base}/owners`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    const owners = []
    for (const userId of await members(workspaceId)) {
      const user = await deps.profiles.getUser(userId)
      if (user && !user.disabled)
        owners.push({ userId, displayName: user.displayName || user.email })
    }
    return c.json({ owners })
  })

  // --- Associations ---------------------------------------------------------------------------

  app.post(`${base}/associations`, async (c) => {
    const { workspaceId, role, actor } = await access(c, 'crm.write')
    requireRecordAccess(role, 'update')
    const body = await jsonObject(c)
    const ref = (key: string) => {
      const value = body[key]
      const item = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
      if (!isCrmObjectType(item.type) || typeof item.id !== 'string' || item.id.length > 128)
        throw invalid({ [key]: 'INVALID' })
      return { type: item.type, id: item.id }
    }
    const label = body.label === undefined || body.label === null ? null : body.label
    if (label !== null && typeof label !== 'string') throw invalid({ label: 'INVALID' })
    const result = await service.associate(workspaceId, ref('from'), ref('to'), label, actor)
    return c.json({ association: result.association }, result.created ? 201 : 200)
  })

  app.delete(`${base}/associations/:associationId`, async (c) => {
    const { workspaceId, role, actor } = await access(c, 'crm.write')
    requireRecordAccess(role, 'update')
    await service.dissociate(workspaceId, c.req.param('associationId'), actor)
    return c.body(null, 204)
  })

  // --- Forecast --------------------------------------------------------------------------------

  app.get(`${base}/deal-forecast`, async (c) => {
    const { workspaceId, role, actor } = await access(c, 'analytics.read')
    if (!workspaceRoleHasPermission(role, 'crm.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'crm.read' })
    requireRecordAccess(role, 'read')

    let nativeOwnerUserIds: readonly string[] | undefined
    if (deps.policies && actor.userId) {
      const loaded = await loadAccessActor(
        deps.policies.forWorkspace(workspaceId),
        actor.userId,
        role,
      )
      const filter = recordListFilter(loaded.actor, 'deal', loaded.teams, 'read')
      if (filter.kind === 'none') nativeOwnerUserIds = []
      else if (filter.kind === 'owned_by') nativeOwnerUserIds = filter.ownerIds
    }

    const repo = await deps.store.forWorkspace(workspaceId)
    return c.json(
      await dealForecastV2Workspace(repo, deps.crm, {
        now: deps.now?.() ?? new Date(),
        ...(nativeOwnerUserIds ? { nativeOwnerUserIds } : {}),
      }),
    )
  })

  // --- Records --------------------------------------------------------------------------------

  app.get(`${base}/:type`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.read')
    requireRecordAccess(role, 'read')
    const query = listQuery(c, type)
    if (query.deleted === 'only') requireRecordAccess(role, 'delete')
    if (deps.policies && actor.userId) {
      const loaded = await loadAccessActor(
        deps.policies.forWorkspace(workspaceId),
        actor.userId,
        role,
      )
      const filter = recordListFilter(loaded.actor, type, loaded.teams, 'read')
      if (filter.kind === 'none') query.ownerUserIds = []
      else if (filter.kind === 'owned_by') query.ownerUserIds = filter.ownerIds
    }
    const page = await service.list(workspaceId, type, query)
    return c.json({ items: page.items.map(recordDto), nextCursor: page.nextCursor })
  })

  app.post(`${base}/:type`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.write')
    requireRecordAccess(role, 'create')
    const key = (c.req.header('idempotency-key') ?? c.req.header('x-aera-idempotency-key'))?.trim()
    if (key !== undefined && (key.length < 8 || key.length > 128))
      throw invalid({ idempotencyKey: 'INVALID' })
    const result = await service.create(
      workspaceId,
      type,
      await jsonObject(c),
      actor,
      key ? { scope: `create:${type}:${actor.userId}`, key } : undefined,
    )
    return c.json({ record: recordDto(result.record) }, result.created ? 201 : 200)
  })

  const requirePolicyRecordAccess = async (
    workspaceId: string,
    role: WorkspaceRole,
    actor: CrmActor,
    type: CrmObjectType,
    action: 'read' | 'update' | 'delete',
    record: CrmRecord,
  ) => {
    if (!deps.policies || !actor.userId) return
    const loaded = await loadAccessActor(
      deps.policies.forWorkspace(workspaceId),
      actor.userId,
      role,
    )
    const filter = recordListFilter(loaded.actor, type, loaded.teams, action)
    if (
      filter.kind === 'none' ||
      (filter.kind === 'owned_by' &&
        (!record.ownerUserId || !filter.ownerIds.includes(record.ownerUserId)))
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  }

  app.get(`${base}/:type/:id`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.read')
    const detail = await service.get(workspaceId, type, c.req.param('id'))
    requireRecordAccess(role, 'read', detail.record)
    await requirePolicyRecordAccess(workspaceId, role, actor, type, 'read', detail.record)
    if (detail.record.deletedAt && !canAccessCrmRecord(role, 'delete', detail.record))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    // Each association carries the other side's label so the card renders without N calls.
    const others = new Map<CrmObjectType, Set<string>>()
    for (const association of detail.associations) {
      const otherIsTo = association.fromType === type && association.fromId === detail.record.id
      const otherType = otherIsTo ? association.toType : association.fromType
      const otherId = otherIsTo ? association.toId : association.fromId
      if (isCrmObjectType(otherType))
        others.set(otherType, (others.get(otherType) ?? new Set()).add(otherId))
    }
    const labels = new Map<string, { displayName: string; deleted: boolean }>()
    for (const [otherType, ids] of others)
      for (const record of await deps.crm.getRecords(workspaceId, otherType, [...ids]))
        labels.set(`${otherType}:${record.id}`, {
          displayName: crmDisplayName(record),
          deleted: Boolean(record.deletedAt),
        })
    const associations = detail.associations.flatMap((association) => {
      const otherIsTo = association.fromType === type && association.fromId === detail.record.id
      const otherType = otherIsTo ? association.toType : association.fromType
      const otherId = otherIsTo ? association.toId : association.fromId
      const label = labels.get(`${otherType}:${otherId}`)
      // Records of other modules are listed by their own APIs; deleted records stay hidden.
      if (!label || label.deleted) return []
      return [
        {
          id: association.id,
          objectType: otherType,
          objectId: otherId,
          displayName: label.displayName,
          label: association.label,
          createdAt: association.createdAt,
        },
      ]
    })
    return c.json({ record: recordDto(detail.record), associations })
  })

  app.patch(`${base}/:type/:id`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.write')
    const current = await deps.crm.getRecord(workspaceId, type, c.req.param('id'))
    if (!current || current.deletedAt) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    requireRecordAccess(role, 'update', current)
    await requirePolicyRecordAccess(workspaceId, role, actor, type, 'update', current)
    const { expectedVersion: _version, ...input } = await jsonObject(c).then((body) => {
      versionField(body)
      return body
    })
    const record = await service.update(
      workspaceId,
      type,
      current.id,
      input,
      _version as number,
      actor,
    )
    return c.json({ record: recordDto(record) })
  })

  app.post(`${base}/deals/:id/stage`, async (c) => {
    const { workspaceId, role, actor } = await access(c, 'crm.write')
    const current = await deps.crm.getRecord(workspaceId, 'deal', c.req.param('id'))
    if (!current || current.deletedAt) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    requireRecordAccess(role, 'update', current)
    await requirePolicyRecordAccess(workspaceId, role, actor, 'deal', 'update', current)
    const body = await jsonObject(c)
    const expectedVersion = versionField(body)
    if (typeof body.stageId !== 'string') throw invalid({ stageId: 'REQUIRED' })
    if (body.pipelineId !== undefined && typeof body.pipelineId !== 'string')
      throw invalid({ pipelineId: 'INVALID' })
    const record = await service.moveDealStage(
      workspaceId,
      current.id,
      {
        stageId: body.stageId,
        ...(typeof body.pipelineId === 'string' ? { pipelineId: body.pipelineId } : {}),
      },
      expectedVersion,
      // A move the person confirmed on an Ask card is recorded with the AI origin.
      actor.userId && askOriginOf(c, actor.userId)
        ? { ...actor, origin: 'ai', correlationId: askOriginOf(c, actor.userId)!.proposalId }
        : actor,
    )
    return c.json({ record: recordDto(record) })
  })

  app.delete(`${base}/:type/:id`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.delete')
    const current = await deps.crm.getRecord(workspaceId, type, c.req.param('id'))
    if (!current || current.deletedAt) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    requireRecordAccess(role, 'delete', current)
    await requirePolicyRecordAccess(workspaceId, role, actor, type, 'delete', current)
    const raw = c.req.query('expectedVersion')
    const expectedVersion = raw === undefined ? null : Number(raw)
    if (expectedVersion !== null && (!Number.isInteger(expectedVersion) || expectedVersion < 1))
      throw invalid({ expectedVersion: 'INVALID' })
    const record = await service.remove(workspaceId, type, current.id, expectedVersion, actor)
    return c.json({ record: recordDto(record) })
  })

  app.post(`${base}/:type/:id/restore`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.delete')
    requireRecordAccess(role, 'delete')
    const record = await service.restore(workspaceId, type, c.req.param('id'), actor)
    return c.json({ record: recordDto(record) })
  })

  app.get(`${base}/:type/:id/history`, async (c) => {
    const type = typeFromPath(c.req.param('type'))
    const { workspaceId, role, actor } = await access(c, 'crm.read')
    const record = await deps.crm.getRecord(workspaceId, type, c.req.param('id'))
    if (!record) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    requireRecordAccess(role, 'read', record)
    await requirePolicyRecordAccess(workspaceId, role, actor, type, 'read', record)
    const rawLimit = c.req.query('limit')
    const limit = rawLimit === undefined ? 25 : Number(rawLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid({ limit: 'INVALID' })
    const cursor = c.req.query('cursor')
    const page = await deps.crm.listAudit(workspaceId, {
      refs: [{ objectType: type, objectId: record.id }],
      limit,
      ...(cursor ? { cursor } : {}),
    })
    return c.json(page)
  })

  return service
}
