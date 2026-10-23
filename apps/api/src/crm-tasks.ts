import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  CRM_ENGAGEMENT_KINDS,
  CRM_LIMITS,
  CRM_TASK_PRIORITIES,
  CRM_TASK_STATUSES,
  CRM_TASK_TYPES,
  crmDueBucket,
  crmLocalDayStart,
  isCrmObjectType,
  uniqueCrmRefs,
  workspaceRoleHasPermission,
  type CrmEngagement,
  type CrmNote,
  type CrmOrigin,
  type CrmRecordDirectory,
  type CrmRecordRef,
  type CrmSaveResult,
  type CrmTask,
  type CrmTaskQuery,
  type CrmWorkAction,
  type CrmWorkAuditEvent,
  type CrmWorkObjectType,
  type CrmWorkStore,
  type Workspace,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import { decodeCrmCursor } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

/** One entry of a record's history as the shared CRM audit trail returns it. */
export type CrmHistoryEvent = {
  id: string
  at: string
  actorId: string | null
  origin: CrmOrigin
  correlationId: string | null
  action: string
  objectType: string
  objectId: string
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

/** Reads the shared CRM audit trail: events of the given objects, newest first. */
export type CrmHistoryReader = (
  workspaceId: string,
  query: { refs: { objectType: string; objectId: string }[]; cursor: string | null; limit: number },
) => Promise<{ items: CrmHistoryEvent[]; nextCursor: string | null }>

/**
 * Race-safe idempotency for creates: the first request that claims `key` fixes the id of the
 * object it creates; a retry with the same key gets that id back and returns that object.
 */
export type CrmIdempotency = {
  claim(workspaceId: string, scope: string, key: string, objectId: string): Promise<string>
}

export type CrmWorkRouteDeps = {
  auth: AuthService
  store: TenantStore
  work: CrmWorkStore
  records: CrmRecordDirectory
  history: CrmHistoryReader
  idempotency: CrmIdempotency
  now?: () => Date
}

type Access = {
  workspace: Workspace
  actorId: string
  role: WorkspaceRole
  can(permission: WorkspacePermission): boolean
}

const denied = (required: WorkspacePermission) =>
  new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required })

const invalid = (field: string, reason = 'INVALID') =>
  new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [field]: reason })

function optionalText(
  body: Record<string, unknown>,
  key: string,
  max: number,
): string | null | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw invalid(key)
  const text = value.trim()
  if (text.length > max) throw invalid(key, 'TOO_LONG')
  return text || null
}

function requiredText(body: Record<string, unknown>, key: string, max: number): string {
  const value = optionalText(body, key, max)
  if (!value) throw invalid(key, 'REQUIRED')
  return value
}

function oneOf<T extends string>(
  body: Record<string, unknown>,
  key: string,
  values: readonly T[],
): T | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value))
    throw invalid(key)
  return value as T
}

function optionalInstant(body: Record<string, unknown>, key: string): string | null | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || value.length > 40 || Number.isNaN(Date.parse(value)))
    throw invalid(key)
  return new Date(value).toISOString()
}

function expectedVersion(value: unknown): number {
  const version = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
    throw invalid('expectedVersion', 'REQUIRED')
  return version
}

function refsField(
  body: Record<string, unknown>,
  key: string,
  options: { min: number },
): CrmRecordRef[] | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalid(key)
  const refs = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw invalid(key)
    const { objectType, objectId } = item as Record<string, unknown>
    if (!isCrmObjectType(objectType) || typeof objectId !== 'string' || !objectId)
      throw invalid(key)
    if (objectId.length > 64) throw invalid(key)
    return { objectType, objectId }
  })
  const unique = uniqueCrmRefs(refs)
  if (unique.length < options.min) throw invalid(key, 'REQUIRED')
  if (unique.length > CRM_LIMITS.related) throw invalid(key, 'TOO_MANY')
  return unique
}

function recordRefFromQuery(c: Context<Env>): CrmRecordRef | undefined {
  const objectType = c.req.query('objectType')
  const objectId = c.req.query('objectId')
  if (objectType === undefined && objectId === undefined) return undefined
  if (!isCrmObjectType(objectType) || !objectId || objectId.length > 64) throw invalid('objectId')
  return { objectType, objectId }
}

function limitFromQuery(c: Context<Env>, fallback = 50): number {
  const raw = c.req.query('limit')
  if (raw === undefined) return fallback
  const limit = Number(raw)
  if (!Number.isInteger(limit) || limit < 1 || limit > CRM_LIMITS.pageSize) throw invalid('limit')
  return limit
}

function cursorFromQuery(c: Context<Env>, length: number): string | null {
  const cursor = c.req.query('cursor')
  if (!cursor) return null
  if (cursor.length > 512 || !decodeCrmCursor(cursor, length)) throw invalid('cursor')
  return cursor
}

/** The audit trail issues its own opaque cursors; only their size is checked here. */
function historyCursor(c: Context<Env>): string | null {
  const cursor = c.req.query('cursor')
  if (!cursor) return null
  if (cursor.length > 512 || !/^[\w=-]+$/.test(cursor)) throw invalid('cursor')
  return cursor
}

/** Only the fields that changed, as `{ field: value }` before and after. */
function diff<T extends Record<string, unknown>>(
  before: T,
  after: T,
  fields: readonly (keyof T & string)[],
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const changed = fields.filter(
    (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
  )
  if (changed.length === 0) return null
  return {
    before: Object.fromEntries(changed.map((field) => [field, before[field]])),
    after: Object.fromEntries(changed.map((field) => [field, after[field]])),
  }
}

const TASK_FIELDS = [
  'title',
  'description',
  'type',
  'status',
  'priority',
  'dueAt',
  'remindAt',
  'ownerId',
  'related',
  'deletedAt',
] as const satisfies readonly (keyof CrmTask)[]

const NOTE_FIELDS = [
  'body',
  'pinned',
  'related',
  'deletedAt',
] as const satisfies readonly (keyof CrmNote)[]

const ENGAGEMENT_FIELDS = [
  'kind',
  'related',
  'occurredAt',
  'direction',
  'outcome',
  'durationSec',
  'subject',
  'body',
  'deletedAt',
] as const satisfies readonly (keyof CrmEngagement)[]

/** A snapshot for the history trail: the named fields only, never anything else. */
const snapshot = <T extends Record<string, unknown>>(
  value: T,
  fields: readonly (keyof T & string)[],
) => Object.fromEntries(fields.map((field) => [field, value[field]]))

function taskDto(task: CrmTask, workspace: Workspace, now: Date) {
  return { ...task, dueBucket: crmDueBucket(task, now, workspace.timezone) }
}

/** Due-window filters of the work queue, in the workspace's calendar. */
function dueWindow(
  due: string | undefined,
  now: Date,
  timeZone: string,
): Pick<CrmTaskQuery, 'dueBefore' | 'dueFrom' | 'withoutDue' | 'status'> {
  if (due === undefined) return {}
  const tomorrow = crmLocalDayStart(now, timeZone, 1)
  if (due === 'overdue') return { status: 'open', dueBefore: now.toISOString() }
  if (due === 'today') return { status: 'open', dueFrom: now.toISOString(), dueBefore: tomorrow }
  if (due === 'week')
    return { status: 'open', dueFrom: tomorrow, dueBefore: crmLocalDayStart(now, timeZone, 8) }
  if (due === 'later') return { status: 'open', dueFrom: crmLocalDayStart(now, timeZone, 8) }
  if (due === 'none') return { status: 'open', withoutDue: true }
  throw invalid('due')
}

const TASK_SORTS: Record<string, CrmTaskQuery['sort']> = {
  dueAt: 'due',
  '-createdAt': 'created',
  '-updatedAt': 'updated',
}

export function registerCrmWorkRoutes(app: Hono<Env>, deps: CrmWorkRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  /** Membership and permission are resolved on the server for every request. */
  const access = async (c: Context<Env>, permission: WorkspacePermission): Promise<Access> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission)) throw denied(permission)
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspace,
      actorId: userId,
      role: membership.role,
      can: (other) => workspaceRoleHasPermission(membership.role, other),
    }
  }

  /** Every ref must name a live record of this workspace; nothing points at a ghost. */
  const assertRecords = async (workspaceId: string, refs: readonly CrmRecordRef[]) => {
    if (refs.length === 0) return
    const found = await deps.records.resolve(workspaceId, refs)
    const missing = refs.filter(
      (ref) =>
        !found.some((item) => item.objectType === ref.objectType && item.objectId === ref.objectId),
    )
    if (missing.length > 0)
      throw new HttpError(422, 'CRM_RECORD_NOT_FOUND', 'errors.validation', {
        related: missing.map((ref) => `${ref.objectType}:${ref.objectId}`).join(','),
      })
  }

  const assertMember = async (workspaceId: string, userId: string) => {
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!membership || membership.status !== 'active') throw invalid('ownerId', 'NOT_A_MEMBER')
  }

  const event = (
    a: Access,
    action: CrmWorkAction,
    objectType: CrmWorkObjectType,
    objectId: string,
    change: { before: Record<string, unknown> | null; after: Record<string, unknown> | null },
    at: string,
  ): CrmWorkAuditEvent => ({
    id: `cae_${randomUUID()}`,
    workspaceId: a.workspace.id,
    at,
    actorId: a.actorId,
    origin: 'user',
    correlationId: null,
    action,
    objectType,
    objectId,
    before: change.before,
    after: change.after,
  })

  /** Create with an optional `Idempotency-Key`: a retry returns the object made the first time. */
  const idempotentId = async (
    c: Context<Env>,
    a: Access,
    scope: string,
    prefix: string,
  ): Promise<{ id: string; replay: boolean }> => {
    const id = `${prefix}_${randomUUID()}`
    const key = c.req.header('idempotency-key')
    if (key === undefined) return { id, replay: false }
    if (!/^[\w.:-]{8,128}$/.test(key))
      throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'errors.invalidBody')
    const owner = await deps.idempotency.claim(a.workspace.id, scope, `${a.actorId}:${key}`, id)
    return { id: owner, replay: owner !== id }
  }

  const replayed = <T>(value: T | undefined): T => {
    if (!value) throw new HttpError(409, 'IDEMPOTENCY_IN_PROGRESS', 'errors.conflict')
    return value
  }

  const saved = <T>(result: CrmSaveResult<T>, notFound: string): T => {
    if (result.kind === 'missing') throw new HttpError(404, notFound, 'errors.notFound')
    if (result.kind === 'conflict')
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict', {
        currentVersion: String((result.current as { version: number }).version),
      })
    return result.value
  }

  // ---- Tasks ----------------------------------------------------------------------------------

  const base = '/workspaces/:workspaceId/crm'

  const loadTask = async (a: Access, taskId: string) => {
    const task = await deps.work.getTask(a.workspace.id, taskId)
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'errors.notFound')
    return task
  }

  /** Deleting someone else's task needs crm.delete; your own (created or owned) needs crm.write. */
  const assertTaskRemovable = (a: Access, task: CrmTask) => {
    if (a.can('crm.delete')) return
    if (task.createdBy !== a.actorId && task.ownerId !== a.actorId) throw denied('crm.delete')
  }

  app.get(`${base}/tasks`, async (c) => {
    const a = await access(c, 'crm.read')
    const at = now()
    const sortParam = c.req.query('sort') ?? 'dueAt'
    const sort = TASK_SORTS[sortParam]
    if (!sort) throw invalid('sort')
    const status = c.req.query('status')
    if (status !== undefined && !(CRM_TASK_STATUSES as readonly string[]).includes(status))
      throw invalid('status')
    const ownerParam = c.req.query('ownerId')
    const text = c.req.query('q')?.trim()
    if (text && text.length > 200) throw invalid('q')
    const related = recordRefFromQuery(c)
    const deleted = c.req.query('deleted')
    if (deleted !== undefined && deleted !== 'only') throw invalid('deleted')
    const window = dueWindow(c.req.query('due'), at, a.workspace.timezone)
    if (window.status && status && window.status !== status) throw invalid('due')
    const query: CrmTaskQuery = {
      sort,
      cursor: cursorFromQuery(c, 2),
      limit: limitFromQuery(c),
      ...window,
      ...(status ? { status: status as CrmTask['status'] } : {}),
      ...(ownerParam ? { ownerId: ownerParam === 'me' ? a.actorId : ownerParam } : {}),
      ...(text ? { text } : {}),
      ...(related ? { related } : {}),
      ...(deleted === 'only' ? { deleted: 'only' as const } : {}),
    }
    const result = await deps.work.listTasks(a.workspace.id, query)
    return c.json({
      items: result.items.map((task) => taskDto(task, a.workspace, at)),
      nextCursor: result.nextCursor,
    })
  })

  app.get(`${base}/tasks/summary`, async (c) => {
    const a = await access(c, 'crm.read')
    const at = now()
    const owner = c.req.query('ownerId') ?? 'me'
    const tasks = await deps.work.listOpenTasks(
      a.workspace.id,
      owner === 'all' ? undefined : owner === 'me' ? a.actorId : owner,
    )
    const counts = { overdue: 0, today: 0, week: 0, later: 0, none: 0 }
    for (const task of tasks) {
      const bucket = crmDueBucket(task, at, a.workspace.timezone)
      if (bucket) counts[bucket] += 1
    }
    return c.json({
      ownerId: owner === 'all' ? null : owner === 'me' ? a.actorId : owner,
      open: tasks.length,
      ...counts,
      at: at.toISOString(),
    })
  })

  app.post(`${base}/tasks`, async (c) => {
    const a = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const { id, replay } = await idempotentId(c, a, 'task.create', 'tsk')
    if (replay)
      return c.json({
        task: taskDto(replayed(await deps.work.getTask(a.workspace.id, id)), a.workspace, now()),
      })
    const title = requiredText(body, 'title', CRM_LIMITS.taskTitle)
    const description = optionalText(body, 'description', CRM_LIMITS.taskDescription) ?? null
    const dueAt = optionalInstant(body, 'dueAt') ?? null
    const remindAt = optionalInstant(body, 'remindAt') ?? null
    if (remindAt && !dueAt) throw invalid('remindAt', 'NEEDS_DUE')
    if (remindAt && dueAt && remindAt > dueAt) throw invalid('remindAt', 'AFTER_DUE')
    const ownerValue = body.ownerId
    if (ownerValue !== undefined && (typeof ownerValue !== 'string' || ownerValue.length > 128))
      throw invalid('ownerId')
    const ownerId = (ownerValue as string | undefined) ?? a.actorId
    if (ownerId !== a.actorId) await assertMember(a.workspace.id, ownerId)
    const related = refsField(body, 'related', { min: 0 }) ?? []
    await assertRecords(a.workspace.id, related)
    const at = now().toISOString()
    const task: CrmTask = {
      id,
      workspaceId: a.workspace.id,
      title,
      description,
      type: oneOf(body, 'type', CRM_TASK_TYPES) ?? 'todo',
      status: 'open',
      priority: oneOf(body, 'priority', CRM_TASK_PRIORITIES) ?? 'normal',
      dueAt,
      remindAt,
      ownerId,
      related,
      createdBy: a.actorId,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
      version: 1,
      deletedAt: null,
    }
    await deps.work.insertTask(task, [
      event(a, 'created', 'task', id, { before: null, after: snapshot(task, TASK_FIELDS) }, at),
    ])
    return c.json({ task: taskDto(task, a.workspace, now()) }, 201)
  })

  app.get(`${base}/tasks/:taskId`, async (c) => {
    const a = await access(c, 'crm.read')
    return c.json({ task: taskDto(await loadTask(a, c.req.param('taskId')), a.workspace, now()) })
  })

  app.patch(`${base}/tasks/:taskId`, async (c) => {
    const a = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const version = expectedVersion(body.expectedVersion)
    const current = await loadTask(a, c.req.param('taskId'))
    if (current.deletedAt) throw new HttpError(409, 'TASK_DELETED', 'errors.conflict')
    const next: CrmTask = { ...current }
    const title = optionalText(body, 'title', CRM_LIMITS.taskTitle)
    if (title === null) throw invalid('title', 'REQUIRED')
    if (title !== undefined) next.title = title
    const description = optionalText(body, 'description', CRM_LIMITS.taskDescription)
    if (description !== undefined) next.description = description
    next.type = oneOf(body, 'type', CRM_TASK_TYPES) ?? next.type
    next.priority = oneOf(body, 'priority', CRM_TASK_PRIORITIES) ?? next.priority
    const dueAt = optionalInstant(body, 'dueAt')
    if (dueAt !== undefined) next.dueAt = dueAt
    const remindAt = optionalInstant(body, 'remindAt')
    if (remindAt !== undefined) next.remindAt = remindAt
    if (next.remindAt && !next.dueAt) throw invalid('remindAt', 'NEEDS_DUE')
    if (next.remindAt && next.dueAt && next.remindAt > next.dueAt)
      throw invalid('remindAt', 'AFTER_DUE')
    if (body.ownerId !== undefined) {
      if (typeof body.ownerId !== 'string' || body.ownerId.length > 128) throw invalid('ownerId')
      if (body.ownerId !== current.ownerId) await assertMember(a.workspace.id, body.ownerId)
      next.ownerId = body.ownerId
    }
    const related = refsField(body, 'related', { min: 0 })
    if (related !== undefined) {
      const added = related.filter(
        (ref) =>
          !current.related.some(
            (item) => item.objectType === ref.objectType && item.objectId === ref.objectId,
          ),
      )
      await assertRecords(a.workspace.id, added)
      next.related = related
    }
    const status = oneOf(body, 'status', CRM_TASK_STATUSES)
    const at = now().toISOString()
    let action: CrmWorkAction = 'updated'
    if (status && status !== current.status) {
      next.status = status
      if (status === 'done') action = 'completed'
      if (current.status !== 'open' && status === 'open') action = 'reopened'
      next.completedAt = status === 'done' ? at : null
    }
    const change = diff(current, next, TASK_FIELDS)
    if (!change) {
      if (current.version !== version)
        throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict', {
          currentVersion: String(current.version),
        })
      return c.json({ task: taskDto(current, a.workspace, now()) })
    }
    next.version = version + 1
    next.updatedAt = at
    const task = saved(
      await deps.work.updateTask(next, version, [event(a, action, 'task', current.id, change, at)]),
      'TASK_NOT_FOUND',
    )
    return c.json({ task: taskDto(task, a.workspace, now()) })
  })

  const setTaskDeleted = async (
    c: Context<Env>,
    deleted: boolean,
  ): Promise<{ a: Access; task: CrmTask }> => {
    const a = await access(c, 'crm.write')
    const body = c.req.method === 'DELETE' ? {} : await jsonObject(c)
    const version = expectedVersion(c.req.query('expectedVersion') ?? body.expectedVersion)
    const current = await loadTask(a, c.req.param('taskId') ?? '')
    assertTaskRemovable(a, current)
    if (Boolean(current.deletedAt) === deleted) return { a, task: current }
    const at = now().toISOString()
    const next: CrmTask = {
      ...current,
      deletedAt: deleted ? at : null,
      updatedAt: at,
      version: version + 1,
    }
    const task = saved(
      await deps.work.updateTask(next, version, [
        event(
          a,
          deleted ? 'deleted' : 'restored',
          'task',
          current.id,
          diff(current, next, TASK_FIELDS)!,
          at,
        ),
      ]),
      'TASK_NOT_FOUND',
    )
    return { a, task }
  }

  app.delete(`${base}/tasks/:taskId`, async (c) => {
    await setTaskDeleted(c, true)
    return c.body(null, 204)
  })

  app.post(`${base}/tasks/:taskId/restore`, async (c) => {
    const { a, task } = await setTaskDeleted(c, false)
    return c.json({ task: taskDto(task, a.workspace, now()) })
  })

  // ---- Notes ----------------------------------------------------------------------------------

  const loadNote = async (a: Access, noteId: string) => {
    const note = await deps.work.getNote(a.workspace.id, noteId)
    if (!note || note.deletedAt) throw new HttpError(404, 'NOTE_NOT_FOUND', 'errors.notFound')
    return note
  }

  /** The author edits their note; anyone else needs crm.delete (owner, admin). */
  const assertAuthor = (a: Access, authorId: string) => {
    if (authorId !== a.actorId && !a.can('crm.delete')) throw denied('crm.delete')
  }

  app.get(`${base}/notes`, async (c) => {
    const a = await access(c, 'crm.read')
    const related = recordRefFromQuery(c)
    if (!related) throw invalid('objectId', 'REQUIRED')
    const items = await deps.work.listNotes(a.workspace.id, related, limitFromQuery(c))
    return c.json({ items })
  })

  app.post(`${base}/notes`, async (c) => {
    const a = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const { id, replay } = await idempotentId(c, a, 'note.create', 'nte')
    if (replay) return c.json({ note: replayed(await deps.work.getNote(a.workspace.id, id)) })
    const text = requiredText(body, 'body', CRM_LIMITS.noteBody)
    const related = refsField(body, 'related', { min: 1 })
    if (!related) throw invalid('related', 'REQUIRED')
    await assertRecords(a.workspace.id, related)
    const pinned = body.pinned === undefined ? false : body.pinned
    if (typeof pinned !== 'boolean') throw invalid('pinned')
    const at = now().toISOString()
    const note: CrmNote = {
      id,
      workspaceId: a.workspace.id,
      body: text,
      related,
      pinned,
      authorId: a.actorId,
      createdAt: at,
      updatedAt: at,
      version: 1,
      deletedAt: null,
    }
    await deps.work.insertNote(note, [
      event(a, 'created', 'note', id, { before: null, after: snapshot(note, NOTE_FIELDS) }, at),
    ])
    return c.json({ note }, 201)
  })

  app.patch(`${base}/notes/:noteId`, async (c) => {
    const a = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const version = expectedVersion(body.expectedVersion)
    const current = await loadNote(a, c.req.param('noteId'))
    assertAuthor(a, current.authorId)
    const next: CrmNote = { ...current }
    const text = optionalText(body, 'body', CRM_LIMITS.noteBody)
    if (text === null) throw invalid('body', 'REQUIRED')
    if (text !== undefined) next.body = text
    if (body.pinned !== undefined) {
      if (typeof body.pinned !== 'boolean') throw invalid('pinned')
      next.pinned = body.pinned
    }
    const change = diff(current, next, NOTE_FIELDS)
    if (!change) return c.json({ note: current })
    const at = now().toISOString()
    next.version = version + 1
    next.updatedAt = at
    const note = saved(
      await deps.work.updateNote(next, version, [
        event(a, 'updated', 'note', current.id, change, at),
      ]),
      'NOTE_NOT_FOUND',
    )
    return c.json({ note })
  })

  app.delete(`${base}/notes/:noteId`, async (c) => {
    const a = await access(c, 'crm.write')
    const version = expectedVersion(c.req.query('expectedVersion'))
    const current = await loadNote(a, c.req.param('noteId'))
    assertAuthor(a, current.authorId)
    const at = now().toISOString()
    const next: CrmNote = { ...current, deletedAt: at, updatedAt: at, version: version + 1 }
    saved(
      await deps.work.updateNote(next, version, [
        event(a, 'deleted', 'note', current.id, diff(current, next, NOTE_FIELDS)!, at),
      ]),
      'NOTE_NOT_FOUND',
    )
    return c.body(null, 204)
  })

  // ---- Logged calls, meetings and emails ------------------------------------------------------

  const loadEngagement = async (a: Access, engagementId: string) => {
    const engagement = await deps.work.getEngagement(a.workspace.id, engagementId)
    if (!engagement || engagement.deletedAt)
      throw new HttpError(404, 'ENGAGEMENT_NOT_FOUND', 'errors.notFound')
    return engagement
  }

  const engagementFields = (body: Record<string, unknown>, into: CrmEngagement) => {
    const occurredAt = optionalInstant(body, 'occurredAt')
    if (occurredAt === null) throw invalid('occurredAt', 'REQUIRED')
    if (occurredAt !== undefined) {
      // A log is about something that happened; a day of slack covers time zones.
      if (Date.parse(occurredAt) > now().getTime() + 24 * 60 * 60_000)
        throw invalid('occurredAt', 'IN_FUTURE')
      into.occurredAt = occurredAt
    }
    const direction = body.direction
    if (direction !== undefined) {
      if (direction !== null && direction !== 'inbound' && direction !== 'outbound')
        throw invalid('direction')
      into.direction = direction
    }
    const outcome = optionalText(body, 'outcome', CRM_LIMITS.outcome)
    if (outcome !== undefined) into.outcome = outcome
    const subject = optionalText(body, 'subject', CRM_LIMITS.engagementSubject)
    if (subject !== undefined) into.subject = subject
    const text = optionalText(body, 'body', CRM_LIMITS.engagementBody)
    if (text !== undefined) into.body = text
    const duration = body.durationSec
    if (duration !== undefined) {
      if (
        duration !== null &&
        (typeof duration !== 'number' ||
          !Number.isInteger(duration) ||
          duration < 0 ||
          duration > 86_400)
      )
        throw invalid('durationSec')
      into.durationSec = duration
    }
  }

  app.post(`${base}/engagements`, async (c) => {
    const a = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const { id, replay } = await idempotentId(c, a, 'engagement.create', 'eng')
    if (replay)
      return c.json({ engagement: replayed(await deps.work.getEngagement(a.workspace.id, id)) })
    const kind = oneOf(body, 'kind', CRM_ENGAGEMENT_KINDS)
    if (!kind) throw invalid('kind', 'REQUIRED')
    const related = refsField(body, 'related', { min: 1 })
    if (!related) throw invalid('related', 'REQUIRED')
    if (body.occurredAt === undefined) throw invalid('occurredAt', 'REQUIRED')
    await assertRecords(a.workspace.id, related)
    const at = now().toISOString()
    const engagement: CrmEngagement = {
      id,
      workspaceId: a.workspace.id,
      kind,
      related,
      occurredAt: at,
      direction: null,
      outcome: null,
      durationSec: null,
      subject: null,
      body: null,
      authorId: a.actorId,
      createdAt: at,
      updatedAt: at,
      version: 1,
      deletedAt: null,
    }
    engagementFields(body, engagement)
    await deps.work.insertEngagement(engagement, [
      event(
        a,
        'created',
        'engagement',
        id,
        { before: null, after: snapshot(engagement, ENGAGEMENT_FIELDS) },
        at,
      ),
    ])
    return c.json({ engagement }, 201)
  })

  app.get(`${base}/engagements/:engagementId`, async (c) => {
    const a = await access(c, 'crm.read')
    return c.json({ engagement: await loadEngagement(a, c.req.param('engagementId')) })
  })

  app.patch(`${base}/engagements/:engagementId`, async (c) => {
    const a = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const version = expectedVersion(body.expectedVersion)
    const current = await loadEngagement(a, c.req.param('engagementId'))
    assertAuthor(a, current.authorId)
    const next: CrmEngagement = { ...current }
    engagementFields(body, next)
    const change = diff(current, next, ENGAGEMENT_FIELDS)
    if (!change) return c.json({ engagement: current })
    const at = now().toISOString()
    next.version = version + 1
    next.updatedAt = at
    const engagement = saved(
      await deps.work.updateEngagement(next, version, [
        event(a, 'updated', 'engagement', current.id, change, at),
      ]),
      'ENGAGEMENT_NOT_FOUND',
    )
    return c.json({ engagement })
  })

  app.delete(`${base}/engagements/:engagementId`, async (c) => {
    const a = await access(c, 'crm.write')
    const version = expectedVersion(c.req.query('expectedVersion'))
    const current = await loadEngagement(a, c.req.param('engagementId'))
    assertAuthor(a, current.authorId)
    const at = now().toISOString()
    const next: CrmEngagement = { ...current, deletedAt: at, updatedAt: at, version: version + 1 }
    saved(
      await deps.work.updateEngagement(next, version, [
        event(a, 'deleted', 'engagement', current.id, diff(current, next, ENGAGEMENT_FIELDS)!, at),
      ]),
      'ENGAGEMENT_NOT_FOUND',
    )
    return c.body(null, 204)
  })

  // ---- Timeline -------------------------------------------------------------------------------

  /**
   * A record's history: its own events plus those of every task, note and engagement ever linked
   * to it, newest first. Read straight from the append-only CRM audit trail.
   */
  app.get(`${base}/timeline`, async (c) => {
    const a = await access(c, 'crm.read')
    const related = recordRefFromQuery(c)
    if (!related) throw invalid('objectId', 'REQUIRED')
    await assertRecords(a.workspace.id, [related])
    const linked = await deps.work.listLinkedWork(a.workspace.id, related)
    const result = await deps.history(a.workspace.id, {
      refs: [related, ...linked],
      cursor: historyCursor(c),
      limit: limitFromQuery(c),
    })
    return c.json(result)
  })
}
