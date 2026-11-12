import { createHash, randomBytes } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  listAll,
  NATIVE_ORIGINS,
  NativeRecordFailure,
  nativeBulkAction,
  normalizePhone,
  workspaceRoleHasPermission,
  type NativeCommand,
  type NativeCommandContext,
  type NativeListQuery,
  type NativeObject,
  type NativeOrigin,
  type NativeRecordsResult,
  type NativeRelated,
  type WorkspaceRole,
} from '@aera/domain'
import type {
  DealAutomationEvent,
  DealAutomationPort,
  DealAutomationSnapshot,
  NativeRecordsStore,
} from '@aera/db'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { TeamTenantStore } from './team'

const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,200}$/
const OBJECTS = {
  contacts: 'contact',
  companies: 'company',
  deals: 'deal',
  pipelines: 'pipeline',
  properties: 'property',
} as const

export type NativeRecordRoutesDeps = {
  auth: AuthService
  store: TeamTenantStore
  records: NativeRecordsStore
  now?: () => Date
  /** Starts deal workflows after a person or an integration changes a deal. */
  dealEvents?: () => ((workspaceId: string, event: DealAutomationEvent) => Promise<unknown>) | null
}

/** Actor on deal changes a workflow makes; it is not a member, so it can never own a record. */
export const NATIVE_AUTOMATION_ACTOR = 'system:automation'

/**
 * The CRM's own deals as workflows see them. Reads and changes go through the same reducer as
 * people's edits, so a workflow cannot do what a person could not, and every change is audited.
 */
export function nativeDealAutomation(
  records: NativeRecordsStore,
  store: TeamTenantStore,
  now: () => Date = () => new Date(),
): DealAutomationPort {
  const context = async (workspaceId: string, route: string): Promise<NativeCommandContext> => {
    const repo = await store.forWorkspace(workspaceId)
    const members = (await repo.listTeamMemberships())
      .filter((item) => item.status === 'active')
      .map((item) => item.userId)
    return {
      now: now().toISOString(),
      actorId: NATIVE_AUTOMATION_ACTOR,
      origin: 'workflow',
      confirmed: false,
      correlationId: null,
      idempotencyKey: null,
      route,
      bodyHash: '',
      activeMemberIds: members,
      allocateId: (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`,
    }
  }
  const get = async (workspaceId: string, dealId: string) => {
    try {
      const result = await records.run(
        workspaceId,
        { type: 'get', object: 'deal', id: dealId },
        await context(workspaceId, 'automation read deal'),
      )
      const body = result.body as Record<string, unknown>
      return body.deletedAt ? null : body
    } catch (error) {
      if (error instanceof NativeRecordFailure) return null
      throw error
    }
  }
  return {
    async read(workspaceId, dealId): Promise<DealAutomationSnapshot | null> {
      const body = await get(workspaceId, dealId)
      if (!body) return null
      const linked = (body.linked ?? {}) as {
        contact?: { name?: string; email?: string | null; phone?: string | null } | null
        company?: { name?: string } | null
      }
      const text = (value: unknown) => (typeof value === 'string' ? value : null)
      const contactEmail = text(linked.contact?.email)
      const subject: Record<string, string | number | boolean | null | string[]> = {}
      // Custom fields first, so a field named like a built-in one cannot hide the real value.
      for (const value of (body.properties as Array<{ key: string; value: unknown }>) ?? []) {
        const raw = value.value
        if (
          typeof raw === 'string' ||
          typeof raw === 'number' ||
          typeof raw === 'boolean' ||
          raw === null
        )
          subject[value.key] = raw
        else if (Array.isArray(raw)) subject[value.key] = raw.map(String)
      }
      Object.assign(subject, {
        recordType: 'deal',
        name: text(body.name),
        pipelineId: text(body.pipelineId),
        stageId: text(body.stageId),
        ownerId: text(body.ownerId),
        amountMinor: typeof body.amountMinor === 'number' ? body.amountMinor : null,
        currency: text(body.currency),
        closeDate: text(body.closeDate),
        lostReason: text(body.lostReason),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        contactName: text(linked.contact?.name),
        contactPhone: text(linked.contact?.phone),
        companyName: text(linked.company?.name),
        email: contactEmail,
      })
      return { subject, ownerId: text(body.ownerId), contactEmail }
    },
    async patch(workspaceId, dealId, patch) {
      const body = await get(workspaceId, dealId)
      if (!body) return 'not_found'
      try {
        await records.run(
          workspaceId,
          { type: 'update', object: 'deal', id: dealId, body: { ...patch, version: body.version } },
          await context(workspaceId, 'automation update deal'),
        )
        return 'ok'
      } catch (error) {
        if (error instanceof NativeRecordFailure)
          return error.kind === 'not_found' ? 'not_found' : 'invalid'
        throw error
      }
    },
  }
}

export function registerNativeRecordRoutes(app: Hono<Env>, deps: NativeRecordRoutesDeps) {
  const now = deps.now ?? (() => new Date())
  const requireUser = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    return userId
  }
  const gate = async (
    c: Context<Env>,
    permission: 'records.read' | 'records.write' | 'records.delete',
  ) => {
    const actorId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(actorId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active') {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    if (!workspaceRoleHasPermission(membership.role, permission)) {
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', undefined, permission)
    }
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    const members = (await repo.listTeamMemberships())
      .filter((item) => item.status === 'active')
      .map((item) => item.userId)
    return { actorId, workspaceId, role: membership.role as WorkspaceRole, members }
  }

  const run = async (
    c: Context<Env>,
    permission: 'records.read' | 'records.write' | 'records.delete',
    command: NativeCommand,
    options: { idempotent: boolean; body: Record<string, unknown> | null },
  ) => {
    const access = await gate(c, permission)
    const key = c.req.header('idempotency-key')
    if (options.idempotent && (!key || !IDEMPOTENCY.test(key))) {
      throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'errors.validation')
    }
    const ctx = contextFor(c, access, options)
    try {
      return answer(c, await deps.records.run(access.workspaceId, command, ctx))
    } catch (error) {
      if (error instanceof NativeRecordFailure) throw httpFailure(error)
      throw error
    }
  }

  const contextFor = (
    c: Context<Env>,
    access: Awaited<ReturnType<typeof gate>>,
    options: { idempotent: boolean; body: Record<string, unknown> | null },
  ): NativeCommandContext => {
    const key = c.req.header('idempotency-key')
    const origin = originOf(c, options.body)
    return {
      now: now().toISOString(),
      actorId: access.actorId,
      origin,
      confirmed: confirmed(c, options.body),
      correlationId: correlation(options.body),
      idempotencyKey: options.idempotent ? (key ?? null) : null,
      route: `${c.req.method} ${c.req.path}`,
      bodyHash: createHash('sha256')
        .update(JSON.stringify(options.body ?? {}))
        .digest('hex'),
      activeMemberIds: access.members,
      allocateId: (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`,
    }
  }

  /** The deal's stage before a change, or undefined when it cannot be read. */
  const dealStage = async (c: Context<Env>, id: string) => {
    if (!deps.dealEvents?.()) return undefined
    try {
      const access = await gate(c, 'records.read')
      const result = await deps.records.run(
        access.workspaceId,
        { type: 'get', object: 'deal', id },
        contextFor(c, access, { idempotent: false, body: null }),
      )
      const stageId = (result.body as { stageId?: unknown }).stageId
      return typeof stageId === 'string' ? stageId : null
    } catch {
      return undefined
    }
  }

  /**
   * Starts deal workflows after the change is saved. A failure here never undoes or fails the
   * change itself; changes a workflow made do not start workflows again.
   */
  const dealEvent = async (
    c: Context<Env>,
    body: Record<string, unknown> | null,
    event: DealAutomationEvent,
  ) => {
    const dispatch = deps.dealEvents?.()
    if (!dispatch || originOf(c, body) === 'workflow') return
    try {
      await dispatch(c.req.param('workspaceId') ?? '', event)
    } catch (error) {
      console.error('deal workflow dispatch failed', error instanceof Error ? error.message : error)
    }
  }

  /**
   * Calls for one record's feed, the way amoCRM and Pipedrive show them, over the last year:
   * calls logged against the record itself plus calls with the phone that belongs to it. A deal
   * uses its client's phone, a contact its own, a company the phones of its people.
   */
  const CALL_OWNERS = { deals: 'deal', contacts: 'contact', companies: 'company' } as const
  for (const [collection, object] of Object.entries(CALL_OWNERS)) {
    app.get(`/workspaces/:workspaceId/records/${collection}/:id/calls`, async (c) => {
      const access = await gate(c, 'records.read')
      if (!workspaceRoleHasPermission(access.role, 'sales.read')) return c.json({ items: [] })
      const id = c.req.param('id')
      const ctx = contextFor(c, access, { idempotent: false, body: null })
      const read = async (command: NativeCommand) => {
        try {
          return (await deps.records.run(access.workspaceId, command, ctx)).body as Record<
            string,
            unknown
          >
        } catch (error) {
          if (error instanceof NativeRecordFailure) throw httpFailure(error)
          throw error
        }
      }
      const detail = await read({ type: 'get', object, id })
      const phones: unknown[] = []
      if (object === 'deal') {
        const linked = detail.linked as { contact?: { phone?: unknown } | null } | undefined
        phones.push(linked?.contact?.phone)
      } else if (object === 'contact') {
        phones.push(detail.phone)
      } else {
        const people = await read({
          type: 'list',
          object: 'contact',
          query: {
            limit: 100,
            cursor: null,
            sort: null,
            q: '',
            ownerId: null,
            pipelineId: null,
            stageId: null,
            companyId: id,
            contactId: null,
            tag: null,
            archived: null,
            deleted: false,
            viewId: null,
          },
        })
        for (const row of (people.items as Array<{ phone?: unknown }> | undefined) ?? [])
          phones.push(row.phone)
      }
      const phoneKeys = new Set(
        phones.map((phone) => normalizePhone(phone ?? null)).filter((key) => key !== null),
      )
      const since = new Date(now().getTime() - 365 * 86_400_000).toISOString()
      const repo = await deps.store.forWorkspace(access.workspaceId)
      const documents = await repo.runSales((writer) =>
        listAll(writer, {
          kind: 'call',
          status: null,
          ownerId: null,
          subjectType: null,
          subjectId: null,
          q: null,
          periodStart: since,
          periodEnd: null,
          cursor: null,
          limit: 50,
        }),
      )
      const items = documents
        .flatMap((doc) => (doc.kind === 'call' ? [doc] : []))
        .filter(
          (doc) =>
            (doc.subjectType === object && doc.subjectId === id) ||
            (doc.phoneKey !== null && phoneKeys.has(doc.phoneKey)),
        )
        .sort((a, b) => (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''))
        .slice(0, 50)
        .map((doc) => ({
          id: doc.id,
          direction: doc.direction,
          outcome: doc.outcome,
          durationSeconds: doc.durationSeconds,
          occurredAt: doc.occurredAt,
          ownerId: doc.ownerId,
          source: doc.source,
        }))
      return c.json({ items })
    })
  }

  for (const [collection, object] of Object.entries(OBJECTS) as Array<
    [keyof typeof OBJECTS, NativeObject]
  >) {
    app.get(`/workspaces/:workspaceId/records/${collection}`, async (c) =>
      run(
        c,
        'records.read',
        { type: 'list', object, query: listQuery(c) },
        { idempotent: false, body: null },
      ),
    )
    app.post(`/workspaces/:workspaceId/records/${collection}`, async (c) => {
      const body = await jsonObject(c)
      const response = await run(
        c,
        'records.write',
        { type: 'create', object, body },
        { idempotent: true, body },
      )
      if (object === 'deal' && response.status === 201) {
        const created = (await response.clone().json()) as { id?: unknown; stageId?: unknown }
        if (typeof created.id === 'string')
          await dealEvent(c, body, {
            dealId: created.id,
            triggers: ['record_created'],
            stageId: typeof created.stageId === 'string' ? created.stageId : null,
          })
      }
      return response
    })
    app.get(`/workspaces/:workspaceId/records/${collection}/:id`, async (c) =>
      run(
        c,
        'records.read',
        { type: 'get', object, id: c.req.param('id') },
        { idempotent: false, body: null },
      ),
    )
    app.patch(`/workspaces/:workspaceId/records/${collection}/:id`, async (c) => {
      const body = await jsonObject(c)
      const id = c.req.param('id')
      const before = object === 'deal' ? await dealStage(c, id) : undefined
      const response = await run(
        c,
        'records.write',
        { type: 'update', object, id, body },
        { idempotent: false, body },
      )
      if (object === 'deal' && response.status === 200 && before !== undefined) {
        const updated = (await response.clone().json()) as { stageId?: unknown }
        const stageId = typeof updated.stageId === 'string' ? updated.stageId : null
        await dealEvent(c, body, {
          dealId: id,
          triggers: stageId !== before ? ['record_updated', 'stage_changed'] : ['record_updated'],
          stageId,
        })
      }
      return response
    })
    app.delete(`/workspaces/:workspaceId/records/${collection}/:id`, async (c) =>
      run(
        c,
        'records.delete',
        { type: 'delete', object, id: c.req.param('id') },
        { idempotent: true, body: null },
      ),
    )
    if (object !== 'property') {
      app.post(`/workspaces/:workspaceId/records/${collection}/:id/restore`, async (c) => {
        const body = await optionalBody(c)
        return run(
          c,
          'records.write',
          { type: 'restore', object, id: c.req.param('id') },
          { idempotent: true, body },
        )
      })
    }
  }

  for (const object of ['contact', 'company', 'deal'] as const) {
    const collection =
      object === 'contact' ? 'contacts' : object === 'company' ? 'companies' : 'deals'
    app.post(`/workspaces/:workspaceId/records/${collection}/bulk`, async (c) => {
      const body = await jsonObject(c)
      const action = nativeBulkAction(body)
      const response = await run(
        c,
        action === 'delete' ? 'records.delete' : 'records.write',
        { type: 'bulk', object, body },
        { idempotent: true, body },
      )
      // Deals moved to another stage start their workflows, as a single move does.
      if (object === 'deal' && action === 'update' && response.status === 200) {
        const result = (await response.clone().json()) as {
          updated?: Array<{ id?: unknown; stageId?: unknown; stageChanged?: unknown }>
        }
        for (const item of result.updated ?? []) {
          if (typeof item.id !== 'string') continue
          const stageId = typeof item.stageId === 'string' ? item.stageId : null
          await dealEvent(c, body, {
            dealId: item.id,
            triggers:
              item.stageChanged === true ? ['record_updated', 'stage_changed'] : ['record_updated'],
            stageId,
          })
        }
      }
      return response
    })
    app.post(`/workspaces/:workspaceId/records/${collection}/:id/merge`, async (c) => {
      const body = await jsonObject(c)
      return run(
        c,
        'records.delete',
        { type: 'merge', object, targetId: c.req.param('id'), body },
        { idempotent: true, body },
      )
    })
  }

  app.get('/workspaces/:workspaceId/records/duplicates', async (c) => {
    const object = c.req.query('object')
    if (object !== 'contact' && object !== 'company' && object !== 'deal') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { object: 'INVALID' })
    }
    return run(c, 'records.read', { type: 'duplicates', object }, { idempotent: false, body: null })
  })

  app.get('/workspaces/:workspaceId/records/associations', async (c) =>
    run(
      c,
      'records.read',
      { type: 'associate', op: 'list', query: listQuery(c) },
      { idempotent: false, body: null },
    ),
  )
  app.post('/workspaces/:workspaceId/records/associations', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'associate', op: 'create', body },
      { idempotent: true, body },
    )
  })
  app.delete('/workspaces/:workspaceId/records/associations/:id', async (c) =>
    run(
      c,
      'records.delete',
      { type: 'associate', op: 'delete', id: c.req.param('id') },
      { idempotent: true, body: null },
    ),
  )

  app.post('/workspaces/:workspaceId/records/pipelines/:id/stages', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'stage', op: 'create', pipelineId: c.req.param('id'), body },
      { idempotent: true, body },
    )
  })
  app.patch('/workspaces/:workspaceId/records/pipelines/:id/stages/:stageId', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      {
        type: 'stage',
        op: 'update',
        pipelineId: c.req.param('id'),
        id: c.req.param('stageId'),
        body,
      },
      { idempotent: false, body },
    )
  })
  app.delete('/workspaces/:workspaceId/records/pipelines/:id/stages/:stageId', async (c) =>
    run(
      c,
      'records.delete',
      { type: 'stage', op: 'delete', pipelineId: c.req.param('id'), id: c.req.param('stageId') },
      { idempotent: true, body: null },
    ),
  )

  app.get('/workspaces/:workspaceId/records/views', async (c) => {
    const object = viewObject(c.req.query('object'))
    return run(
      c,
      'records.read',
      { type: 'views', op: 'list', object },
      { idempotent: false, body: null },
    )
  })
  app.post('/workspaces/:workspaceId/records/views', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'views', op: 'create', body },
      { idempotent: true, body },
    )
  })
  app.get('/workspaces/:workspaceId/records/views/:id', async (c) =>
    run(
      c,
      'records.read',
      { type: 'views', op: 'get', id: c.req.param('id') },
      { idempotent: false, body: null },
    ),
  )
  app.patch('/workspaces/:workspaceId/records/views/:id', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'views', op: 'update', id: c.req.param('id'), body },
      { idempotent: false, body },
    )
  })
  app.delete('/workspaces/:workspaceId/records/views/:id', async (c) =>
    run(
      c,
      'records.delete',
      { type: 'views', op: 'delete', id: c.req.param('id') },
      { idempotent: true, body: null },
    ),
  )

  app.get('/workspaces/:workspaceId/records/audit', async (c) => {
    const object = viewObject(c.req.query('object'))
    const id = c.req.query('id') ?? ''
    if (!object)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { object: 'INVALID' })
    return run(
      c,
      'records.read',
      { type: 'audit', object, id, query: listQuery(c) },
      { idempotent: false, body: null },
    )
  })
}

function answer(c: Context<Env>, result: NativeRecordsResult) {
  if (result.status === 204) return c.body(null, 204)
  return c.json(result.body, result.status as 200)
}

function httpFailure(error: NativeRecordFailure): HttpError {
  if (error.kind === 'not_found') return new HttpError(404, 'RECORD_NOT_FOUND', 'records.notFound')
  if (error.kind === 'unconfirmed')
    return new HttpError(403, 'AI_CONFIRMATION_REQUIRED', 'records.aiConfirmation')
  if (error.kind === 'conflict' && error.code === 'VERSION_CONFLICT') {
    return new HttpError(409, 'VERSION_CONFLICT', 'records.versionConflict')
  }
  if (error.kind === 'conflict') return new HttpError(409, error.code, 'records.conflict')
  return new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', error.fields)
}

function originOf(c: Context<Env>, body: Record<string, unknown> | null): NativeOrigin {
  const raw = body?.origin ?? c.req.header('x-aera-record-origin') ?? 'user'
  return (NATIVE_ORIGINS as readonly string[]).includes(String(raw))
    ? (raw as NativeOrigin)
    : 'user'
}

function confirmed(c: Context<Env>, body: Record<string, unknown> | null) {
  return body?.confirmed === true || c.req.header('x-aera-record-confirmed') === 'true'
}

function correlation(body: Record<string, unknown> | null) {
  const value = body?.correlationId
  return typeof value === 'string' && value.length <= 80 ? value : null
}

function listQuery(c: Context<Env>): NativeListQuery {
  const limit = Number(c.req.query('limit') ?? '50')
  const archived = c.req.query('archived')
  return {
    limit: Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50,
    cursor: c.req.query('cursor') ?? null,
    sort: c.req.query('sort') ?? null,
    q: (c.req.query('q') ?? '').slice(0, 200),
    ownerId: c.req.query('ownerId') ?? null,
    pipelineId: c.req.query('pipelineId') ?? null,
    stageId: c.req.query('stageId') ?? null,
    companyId: c.req.query('companyId') ?? null,
    contactId: c.req.query('contactId') ?? null,
    tag: c.req.query('tag') ?? null,
    archived: archived === 'true' ? true : archived === 'false' ? false : null,
    deleted: c.req.query('deleted') === 'true',
    viewId: c.req.query('viewId') ?? null,
  }
}

function viewObject(value: string | undefined): NativeObject | null {
  if (
    value === 'contact' ||
    value === 'company' ||
    value === 'deal' ||
    value === 'pipeline' ||
    value === 'property'
  ) {
    return value
  }
  return null
}

async function optionalBody(c: Context<Env>) {
  const text = await c.req.text()
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
  }
  return parsed as Record<string, unknown>
}

export type { NativeRelated }
