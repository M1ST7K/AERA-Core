import { createHash, randomBytes } from 'node:crypto'
import {
  minimumRoleForPermission,
  NativeRecordFailure,
  workspaceRoleHasPermission,
  WorkError,
  type WorkGateway,
  type NativeCommand,
  type NativeCommandContext,
  type NativeListQuery,
  type NativeRecordsResult,
  type WorkEngine,
  type WorkRecord,
  type ExportFormat,
  type RecordType,
  type TaskQuery,
  type TaskSort,
  type TaskStatus,
  type TaskType,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { askOriginOf, HttpError, type Env } from './http'
import { notifyNoteMentions, parseMentions } from './note-mentions'
import {
  decodeImportBase64,
  encodeTable,
  isLegacyXls,
  mapRows,
  parseCsv,
  parseXlsx,
} from './work-bytes'

type NativeRecords = {
  run(
    workspaceId: string,
    command: NativeCommand,
    ctx: NativeCommandContext,
  ): Promise<NativeRecordsResult>
}

type Deps = {
  store: TenantStore
  requireUser: (c: Context<Env>) => Promise<string>
  now: () => Date
  /** When present, imported contacts, companies and deals are written into the native CRM. */
  nativeRecords?: NativeRecords
}

const IDEM = /^[A-Za-z0-9_-]{16,80}$/
const RECORD: readonly RecordType[] = ['contact', 'company', 'deal', 'catalog']

export function registerWorkRoutes(app: Hono<Env>, deps: Deps) {
  const limited = bodyLimit({
    maxSize: 8 * 1024 * 1024,
    onError: () => {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'errors.payloadTooLarge')
    },
  })

  const guard = async (c: Context<Env>, permission: WorkspacePermission) => {
    const userId = await deps.requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    if (!workspaceId) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission)) {
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        requiredPermission: permission,
        requiredRole: minimumRoleForPermission(permission),
      })
    }
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, repo, role: membership.role }
  }

  /** A task may only be assigned to an active member of the same workspace. */
  const assertMember = async (c: Context<Env>, ownerId: unknown, actorId: string) => {
    if (ownerId == null || ownerId === '' || ownerId === actorId) return
    const membership =
      typeof ownerId === 'string'
        ? (await deps.store.listMemberships(ownerId)).find(
            (item) => item.workspaceId === c.req.param('workspaceId'),
          )
        : undefined
    if (!membership || membership.status !== 'active')
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        ownerId: 'NOT_A_MEMBER',
      })
  }

  /** Tells colleagues @mentioned in a saved note; a replayed request is deduplicated by the centre. */
  const mentionNotice = async (
    c: Context<Env>,
    repo: Awaited<ReturnType<TenantStore['forWorkspace']>>,
    authorId: string,
    body: unknown,
  ) => {
    const note = (body as { note?: { id?: unknown; body?: unknown } } | null)?.note
    if (!note || typeof note.id !== 'string' || typeof note.body !== 'string') return
    if (parseMentions(note.body).length === 0) return
    const noteId = note.id
    const targets = await repo.work().read((engine) =>
      engine
        .snapshot()
        .links.filter((link) => link.fromType === 'note' && link.fromId === noteId)
        .map((link) => ({ entityType: link.toType, entityId: link.toId })),
    )
    await notifyNoteMentions({
      workspaceId: c.req.param('workspaceId') ?? '',
      authorId,
      noteId,
      body: note.body,
      targets,
    })
  }

  app.get('/workspaces/:workspaceId/tasks', async (c) => {
    const { repo } = await guard(c, 'tasks.read')
    const query = taskQuery(c.req.query())
    const page = await repo.work().read((engine) => engine.listTasks(query))
    return c.json(page)
  })

  app.get('/workspaces/:workspaceId/tasks/analytics', async (c) => {
    const { repo } = await guard(c, 'tasks.read')
    const { timezone } = await repo.getWorkspace()
    return c.json(await repo.work().read((engine) => engine.analytics(timezone)))
  })

  app.get('/workspaces/:workspaceId/tasks/calendar', async (c) => {
    const { repo } = await guard(c, 'tasks.read')
    const from = c.req.query('from') ?? ''
    const to = c.req.query('to') ?? ''
    const items = await repo.work().read((engine) => engine.calendar(from, to))
    return c.json({ items })
  })

  app.post('/workspaces/:workspaceId/tasks', async (c) => {
    const { userId, repo, role } = await guard(c, 'tasks.write')
    const raw = await c.req.text()
    const body = fromUser(objectBody(raw))
    // A task the person confirmed on an Ask card is marked as AI-made and points to the proposal.
    const ask = askOriginOf(c, userId)
    if (ask) Object.assign(body, { origin: 'AI', correlationId: ask.proposalId })
    // A task created without an owner belongs to its author (amoCRM, HubSpot): an unowned task
    // never reaches «Мой календарь» or the reminder. An explicit null still leaves it unassigned.
    if (!('ownerId' in body)) body.ownerId = userId
    if (
      body.ownerId &&
      body.ownerId !== userId &&
      !workspaceRoleHasPermission(role, 'tasks.assign')
    )
      throw denied('tasks.assign')
    await assertMember(c, body.ownerId, userId)
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 201,
      body: engine.createTask(body, userId),
    }))
    return c.json(outcome.body, outcome.status as 201)
  })

  app.get('/workspaces/:workspaceId/tasks/:taskId', async (c) => {
    const { repo } = await guard(c, 'tasks.read')
    const task = await repo.work().read((engine) => engine.getTask(c.req.param('taskId')))
    if (!task) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const links = await repo
      .work()
      .read((engine) =>
        engine
          .snapshot()
          .links.filter((link) => link.fromType === 'task' && link.fromId === task.id),
      )
    return c.json({
      task,
      associations: links.map((link) => ({ entityType: link.toType, entityId: link.toId })),
    })
  })

  app.patch('/workspaces/:workspaceId/tasks/:taskId', async (c) => {
    const { userId, repo, role } = await guard(c, 'tasks.write')
    const raw = await c.req.text()
    const body = fromUser(objectBody(raw))
    if ('ownerId' in body && !workspaceRoleHasPermission(role, 'tasks.assign'))
      throw denied('tasks.assign')
    await assertMember(c, body.ownerId, userId)
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.updateTask(c.req.param('taskId'), body, userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.post('/workspaces/:workspaceId/tasks/:taskId/complete', async (c) => {
    const { userId, repo } = await guard(c, 'tasks.write')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.completeTask(c.req.param('taskId'), userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.delete('/workspaces/:workspaceId/tasks/:taskId', async (c) => {
    const { userId, repo } = await guard(c, 'tasks.delete')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.deleteTask(c.req.param('taskId'), objectBody(raw), userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.get('/workspaces/:workspaceId/notes', async (c) => {
    const { repo } = await guard(c, 'notes.read')
    const entityType = c.req.query('entityType') ?? ''
    const entityId = c.req.query('entityId') ?? ''
    const page = await repo
      .work()
      .read((engine) =>
        engine.listNotes(
          entityType,
          entityId,
          c.req.query('cursor'),
          numberQuery(c.req.query('limit')),
        ),
      )
    return c.json(page)
  })

  app.post('/workspaces/:workspaceId/notes', async (c) => {
    const { userId, repo } = await guard(c, 'notes.write')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 201,
      body: engine.createNote(objectBody(raw), userId),
    }))
    await mentionNotice(c, repo, userId, outcome.body)
    return c.json(outcome.body, outcome.status as 201)
  })

  app.patch('/workspaces/:workspaceId/notes/:noteId', async (c) => {
    const { userId, repo } = await guard(c, 'notes.write')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.updateNote(c.req.param('noteId'), objectBody(raw), userId),
    }))
    await mentionNotice(c, repo, userId, outcome.body)
    return c.json(outcome.body, outcome.status as 200)
  })

  app.delete('/workspaces/:workspaceId/notes/:noteId', async (c) => {
    const { userId, repo } = await guard(c, 'notes.delete')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.deleteNote(c.req.param('noteId'), objectBody(raw), userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.get('/workspaces/:workspaceId/activities', async (c) => {
    const { repo } = await guard(c, 'activities.read')
    const page = await repo
      .work()
      .read((engine) =>
        engine.listActivities(
          c.req.query('entityType') ?? '',
          c.req.query('entityId') ?? '',
          c.req.query('cursor'),
          numberQuery(c.req.query('limit')),
        ),
      )
    return c.json(page)
  })

  app.post('/workspaces/:workspaceId/activities', async (c) => {
    const { userId, repo } = await guard(c, 'activities.write')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 201,
      body: engine.recordActivity(fromUser(objectBody(raw)), userId),
    }))
    return c.json(outcome.body, outcome.status as 201)
  })

  app.get('/workspaces/:workspaceId/search', async (c) => {
    const { repo } = await guard(c, 'search.read')
    const q = c.req.query('q') ?? ''
    const types = c.req.query('types')?.split(',').filter(Boolean) ?? null
    const groups = await repo.work().read((engine) => engine.search(q, types))
    if (!types || types.includes('source')) {
      const needle = q.trim().toLowerCase()
      const connections = await repo.listConnections()
      groups.push({
        type: 'source',
        items: connections
          .filter((connection) => connection.displayName.toLowerCase().includes(needle))
          .slice(0, 20)
          .map((connection) => ({
            id: connection.id,
            type: 'source',
            title: connection.displayName,
            subtitle: connection.kind,
            href: `/connect/${connection.id}`,
          })),
      })
    }
    return c.json({ groups })
  })

  app.get('/workspaces/:workspaceId/views', async (c) => {
    const { userId, repo } = await guard(c, 'views.manage')
    return c.json({ items: await repo.work().read((engine) => engine.listViews(userId)) })
  })

  app.post('/workspaces/:workspaceId/views', async (c) => {
    const { userId, repo } = await guard(c, 'views.manage')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 201,
      body: engine.saveView(objectBody(raw), userId),
    }))
    return c.json(outcome.body, outcome.status as 201)
  })

  app.delete('/workspaces/:workspaceId/views/:viewId', async (c) => {
    const { userId, repo } = await guard(c, 'views.manage')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.deleteView(c.req.param('viewId'), userId, objectBody(raw)),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.post('/workspaces/:workspaceId/imports', limited, async (c) => {
    const { userId, repo } = await guard(c, 'imports.create')
    const raw = await c.req.text()
    const body = objectBody(raw)
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 201,
      body: runImport(engine, body, userId, Boolean(deps.nativeRecords)),
    }))
    let nativeProjected = 0
    if (deps.nativeRecords && outcome.body.created.length) {
      try {
        nativeProjected = await projectPendingNativeImports(
          deps.nativeRecords,
          c.req.param('workspaceId'),
          repo,
          deps.now,
          outcome.body.job.id,
        )
      } catch (error) {
        // A committed outbox survives provider/DB outages: never turn this into false success.
        console.error(
          '[work-import] native projection deferred',
          error instanceof Error ? error.name : 'unknown',
        )
      }
    }
    const job = await repo.work().read((engine) => engine.getImport(outcome.body.job.id))
    return c.json({ job: job ?? outcome.body.job, audit: outcome.body.audit, nativeProjected }, 201)
  })

  app.get('/workspaces/:workspaceId/imports/:jobId', async (c) => {
    const { repo } = await guard(c, 'imports.read')
    const job = await repo.work().read((engine) => engine.getImport(c.req.param('jobId')))
    if (!job) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json({ job })
  })

  app.post('/workspaces/:workspaceId/exports', async (c) => {
    const { userId, repo } = await guard(c, 'exports.create')
    const raw = await c.req.text()
    const body = objectBody(raw)
    const entityType = typeof body.entityType === 'string' ? body.entityType : ''
    const format: ExportFormat =
      body.format === 'xlsx' ? 'xlsx' : body.format === 'csv' ? 'csv' : 'csv'
    if (body.format !== 'csv' && body.format !== 'xlsx')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.invalidBody', { format: 'UNSUPPORTED' })
    const filter = stringMap(body.filter)
    const outcome = await repo.work().commit(idem(c, raw), (engine) => {
      const prepared = engine.prepareExport(entityType, filter)
      const file = encodeTable(format, prepared.columns, prepared.rows)
      return {
        status: 201,
        body: engine.saveExport({
          entityType,
          format,
          filter,
          contentBase64: file.bytes.toString('base64'),
          contentType: file.contentType,
          fileName: `aera-export.${file.extension}`,
          actorId: userId,
        }),
      }
    })
    return c.json(outcome.body, outcome.status as 201)
  })

  app.get('/workspaces/:workspaceId/exports/:jobId', async (c) => {
    const { repo } = await guard(c, 'exports.create')
    const job = await repo.work().read((engine) => engine.readExport(c.req.param('jobId')))
    const { contentBase64: _file, ...meta } = job
    void _file
    return c.json({ job: meta })
  })

  app.get('/workspaces/:workspaceId/exports/:jobId/file', async (c) => {
    const { repo } = await guard(c, 'exports.create')
    const job = await repo.work().read((engine) => engine.readExport(c.req.param('jobId')))
    const bytes = Buffer.from(job.contentBase64, 'base64')
    return c.body(bytes, 200, {
      'content-type': job.contentType,
      'content-disposition': `attachment; filename="${job.fileName}"`,
    })
  })

  app.get('/workspaces/:workspaceId/duplicates', async (c) => {
    const { repo } = await guard(c, 'duplicates.read')
    const items = await repo
      .work()
      .read((engine) => engine.listDuplicates(c.req.query('entityType')))
    return c.json({ items })
  })

  app.get('/workspaces/:workspaceId/duplicates/history', async (c) => {
    const { repo } = await guard(c, 'duplicates.read')
    const items = await repo
      .work()
      .read((engine) => engine.listDuplicateHistory(c.req.query('entityType')))
    return c.json({ items })
  })

  app.post('/workspaces/:workspaceId/duplicates/:suggestionId/merge', async (c) => {
    const { userId, repo } = await guard(c, 'duplicates.merge')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.mergeDuplicate(c.req.param('suggestionId'), objectBody(raw), userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.post('/workspaces/:workspaceId/duplicates/:suggestionId/reject', async (c) => {
    const { userId, repo } = await guard(c, 'duplicates.merge')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.rejectDuplicate(c.req.param('suggestionId'), objectBody(raw), userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.post('/workspaces/:workspaceId/bulk', async (c) => {
    const { userId, repo } = await guard(c, 'bulk.apply')
    const raw = await c.req.text()
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 200,
      body: engine.applyBulk(objectBody(raw), userId),
    }))
    return c.json(outcome.body, outcome.status as 200)
  })

  app.get('/workspaces/:workspaceId/attachments', async (c) => {
    const { repo } = await guard(c, 'attachments.read')
    const items = await repo
      .work()
      .read((engine) =>
        engine.listAttachments(c.req.query('entityType') ?? '', c.req.query('entityId') ?? ''),
      )
    return c.json({ items })
  })

  app.post('/workspaces/:workspaceId/attachments', limited, async (c) => {
    const { userId, repo } = await guard(c, 'attachments.write')
    const raw = await c.req.text()
    const body = objectBody(raw)
    const outcome = await repo.work().commit(idem(c, raw), (engine) => ({
      status: 201,
      body: engine.addAttachment({
        fileName: String(body.fileName ?? ''),
        contentType: String(body.contentType ?? ''),
        contentBase64: String(body.contentBase64 ?? ''),
        sha256: createHash('sha256')
          .update(Buffer.from(String(body.contentBase64 ?? ''), 'base64'))
          .digest('hex'),
        entityType: String(body.entityType ?? ''),
        entityId: String(body.entityId ?? ''),
        actorId: userId,
      }),
    }))
    return c.json(outcome.body, outcome.status as 201)
  })

  app.get('/workspaces/:workspaceId/attachments/:attachmentId/file', async (c) => {
    const { repo } = await guard(c, 'attachments.read')
    const file = await repo
      .work()
      .read((engine) => engine.readAttachment(c.req.param('attachmentId')))
    return c.body(Buffer.from(file.contentBase64, 'base64'), 200, {
      'content-type': file.contentType,
      'content-disposition': `attachment; filename="${file.fileName.replaceAll('"', '')}"`,
    })
  })
}

export function httpErrorFromWork(err: WorkError) {
  const status =
    err.code === 'NOT_FOUND' || err.code === 'RECORD_NOT_FOUND'
      ? 404
      : err.code === 'CONFLICT' ||
          err.code === 'IDEMPOTENCY_CONFLICT' ||
          err.code === 'NOT_DETERMINISTIC'
        ? 409
        : 400
  return new HttpError(
    status,
    err.code,
    'errors.invalidBody',
    err.field ? { [err.field]: err.code } : undefined,
  )
}

/**
 * What a person writes through the API is their own action. Only server-side callers (workflows,
 * integrations, AI) set another origin or a correlation id; a request body cannot claim one.
 */
function fromUser(body: Record<string, unknown>): Record<string, unknown> {
  const { origin: _origin, correlationId: _correlationId, ...rest } = body
  return { ...rest, origin: 'user' }
}

function denied(permission: WorkspacePermission) {
  return new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
    requiredPermission: permission,
    requiredRole: minimumRoleForPermission(permission),
  })
}

function objectBody(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
    return parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
  }
}

function idem(
  c: { req: { header: (name: string) => string | undefined; method: string; path: string } },
  raw: string,
) {
  const key = c.req.header('idempotency-key')
  if (!key || !IDEM.test(key))
    throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'errors.invalidBody', {
      'idempotency-key': 'REQUIRED',
    })
  return {
    key,
    hash: createHash('sha256').update(`${c.req.method} ${c.req.path} ${raw}`).digest('hex'),
  }
}

function numberQuery(value: string | undefined) {
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : undefined
}

function taskQuery(query: Record<string, string>): TaskQuery {
  const next: TaskQuery = {}
  if (query.cursor) next.cursor = query.cursor
  if (query.limit) {
    const limit = numberQuery(query.limit)
    if (limit) next.limit = limit
  }
  if (query.sort) next.sort = query.sort as TaskSort
  if (query.direction === 'asc' || query.direction === 'desc') next.direction = query.direction
  if (query.status) next.status = query.status as TaskStatus
  if (query.type) next.type = query.type as TaskType
  if (query.ownerId) next.ownerId = query.ownerId
  if (query.entityType) next.entityType = query.entityType
  if (query.entityId) next.entityId = query.entityId
  if (query.dueBefore) next.dueBefore = query.dueBefore
  if (query.dueAfter) next.dueAfter = query.dueAfter
  if (query.q) next.q = query.q
  return next
}

function stringMap(value: unknown) {
  if (value == null) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.invalidBody', { filter: 'INVALID' })
  const next: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.invalidBody', { filter: 'INVALID' })
    next[key] = item
  }
  return next
}

function runImport(
  engine: WorkEngine,
  body: Record<string, unknown>,
  actorId: string,
  nativeProjection: boolean,
) {
  const format = typeof body.format === 'string' ? body.format : ''
  if (format !== 'csv' && format !== 'xlsx' && format !== 'xls')
    throw new WorkError('VALIDATION_FAILED', 'format')
  const fileName = typeof body.fileName === 'string' ? body.fileName : 'import'
  if (body.mode !== 'entity' && body.mode !== 'contact_and_deal')
    throw new WorkError('VALIDATION_FAILED', 'mode')
  const mode = body.mode
  const entityType = mode === 'contact_and_deal' ? 'deal' : body.entityType
  if (typeof entityType !== 'string' || !RECORD.includes(entityType as RecordType))
    throw new WorkError('VALIDATION_FAILED', 'entityType')
  let bytes: Buffer
  try {
    bytes = decodeImportBase64(body.contentBase64)
  } catch {
    throw new WorkError('VALIDATION_FAILED', 'contentBase64')
  }
  if (format === 'xls' || isLegacyXls(bytes)) {
    return engine.failedImport({
      format: 'xls',
      fileName,
      entityType,
      mode,
      code: 'XLS_UNSUPPORTED',
      actorId,
    })
  }
  if (!body.mapping || typeof body.mapping !== 'object' || Array.isArray(body.mapping))
    throw new WorkError('VALIDATION_FAILED', 'mapping')
  const mapping: Record<string, string> = {}
  for (const [field, header] of Object.entries(body.mapping)) {
    if (typeof header !== 'string' || !header.trim()) continue
    mapping[field] = header
  }
  let table
  try {
    table = format === 'xlsx' ? parseXlsx(bytes) : parseCsv(new TextDecoder().decode(bytes))
  } catch (error) {
    const code =
      error instanceof Error &&
      /^(CSV_UNREADABLE|IMPORT_ROW_LIMIT|IMPORT_COLUMN_LIMIT|XLSX_COLUMN_LIMIT|XLSX_SHARED_STRINGS_LIMIT|HEADER_MISSING|HEADER_DUPLICATE)$/.test(
        error.message,
      )
        ? error.message
        : 'FILE_UNREADABLE'
    return engine.failedImport({
      format,
      fileName,
      entityType,
      mode,
      code,
      actorId,
    })
  }
  if (table.headers.length === 0 || table.headers.every((header) => !header)) {
    return engine.failedImport({
      format,
      fileName,
      entityType,
      mode,
      code: 'HEADER_MISSING',
      actorId,
    })
  }
  return engine.importRows({
    format,
    fileName,
    entityType: entityType as RecordType,
    mode,
    rows: mapRows(table, mapping),
    actorId,
    nativeProjection,
  })
}

const EMPTY_LIST: NativeListQuery = {
  limit: 20,
  cursor: null,
  sort: null,
  q: '',
  ownerId: null,
  pipelineId: null,
  stageId: null,
  companyId: null,
  contactId: null,
  tag: null,
  archived: null,
  deleted: false,
  viewId: null,
}

function nativeContext(actorId: string, now: () => Date, route: string): NativeCommandContext {
  return {
    now: now().toISOString(),
    actorId,
    origin: 'user',
    confirmed: true,
    correlationId: null,
    idempotencyKey: null,
    route,
    bodyHash: route,
    activeMemberIds: [],
    allocateId: (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`,
  }
}

/** Stable IDs and native idempotency survive a crash between CRM commit and Work ACK. */
function nativeImportContext(
  workspaceId: string,
  workId: string,
  actorId: string,
  command: NativeCommand,
  now: () => Date,
): NativeCommandContext {
  const context = nativeContext(actorId, now, 'import:' + workId)
  const hash = createHash('sha256').update(JSON.stringify(command)).digest('hex')
  return {
    ...context,
    idempotencyKey: 'native-import-' + workId,
    bodyHash: hash,
    allocateId: (prefix) =>
      prefix +
      '_' +
      createHash('sha256')
        .update([workspaceId, workId, prefix].join('\0'))
        .digest('hex')
        .slice(0, 24),
  }
}

/**
 * Replay a bounded persisted batch. Native idempotency plus stable IDs are shared
 * across API replicas; workspace Work commits ACK the same pending work record.
 */
export async function projectPendingNativeImports(
  records: NativeRecords,
  workspaceId: string,
  repo: { work: () => WorkGateway },
  now: () => Date,
  jobId?: string,
  limit = 50,
  actorAllowed?: (actorId: string) => Promise<boolean>,
): Promise<number> {
  const pending = await repo
    .work()
    .read((engine) => engine.pendingNativeImportProjections(limit, jobId))
  if (pending.length === 0) return 0
  // Authorization precedes *all* native commands, including default-pipeline creation.
  // A revoked actor's outbox remains pending; it must not create an empty CRM pipeline.
  const actionable: typeof pending = []
  for (const item of pending) {
    if (!actorAllowed || (await actorAllowed(item.actorId))) actionable.push(item)
  }
  if (actionable.length === 0) return 0
  const pipeline = actionable.some((item) => item.record.entityType === 'deal')
    ? await defaultPipeline(records, workspaceId, actionable[0]!.actorId, now, actorAllowed)
    : null
  let projected = 0
  for (const { jobId: importId, record, actorId } of actionable) {
    // Revalidate after upstream pipeline discovery; owner access can change during I/O.
    if (actorAllowed && !(await actorAllowed(actorId))) continue
    const command = nativeCreate(record, pipeline)
    if (!command) continue
    try {
      const result = await records.run(
        workspaceId,
        command,
        nativeImportContext(workspaceId, record.id, actorId, command, now),
      )
      const nativeId =
        result.kind === 'entity' || result.kind === 'replay' ? idOf(result.body) : null
      if (!nativeId) throw new Error('NATIVE_PROJECTION_RESULT_INVALID')
      await repo.work().commit(null, (engine) => ({
        status: 200,
        body: engine.completeNativeImportProjection(importId, record.id, nativeId),
      }))
      projected += 1
    } catch (error) {
      if (error instanceof NativeRecordFailure) {
        await repo.work().commit(null, (engine) => ({
          status: 200,
          body: engine.rejectNativeImportProjection(importId, record.id, error.code),
        }))
        continue
      }
      // DB and transport failures stay pending for the later reconciler.
      throw error
    }
  }
  return projected
}

/** Reconcile a bounded number of persisted imports each sweep. */
export async function reconcilePendingNativeImports(
  store: TenantStore,
  records: NativeRecords,
  now: () => Date,
  maxWorkspaces = 20,
  canProcess?: (workspaceId: string) => Promise<boolean>,
  isActorActive?: (actorId: string) => Promise<boolean>,
): Promise<number> {
  const workspaceIds = await store.listWorkspaceIds()
  if (!workspaceIds.length || maxWorkspaces <= 0) return 0
  // Cover all tenants over successive windows, not the same lexical first 20 forever.
  const first = (Math.floor(now().getTime() / 60_000) * maxWorkspaces) % workspaceIds.length
  let total = 0
  for (let offset = 0; offset < Math.min(maxWorkspaces, workspaceIds.length); offset += 1) {
    const workspaceId = workspaceIds[(first + offset) % workspaceIds.length]!
    try {
      const repo = await store.forWorkspace(workspaceId)
      const workspace = await repo.getWorkspace()
      if (
        (workspace.status ?? 'active') !== 'active' ||
        (canProcess && !(await canProcess(workspaceId)))
      )
        continue
      total += await projectPendingNativeImports(
        records,
        workspaceId,
        repo,
        now,
        undefined,
        50,
        async (actorId) => {
          // Outbox execution is detached from the original HTTP session. Fail closed
          // when no current identity assertion is supplied, or when disabled/unverified.
          if (!isActorActive || !(await isActorActive(actorId))) return false
          return (await store.listMemberships(actorId)).some(
            (membership) =>
              membership.workspaceId === workspaceId &&
              membership.status === 'active' &&
              workspaceRoleHasPermission(membership.role, 'imports.create') &&
              workspaceRoleHasPermission(membership.role, 'records.write'),
          )
        },
      )
    } catch (error) {
      // One broken tenant must not block recovery for every other tenant.
      console.error(
        '[work-import] native projection sweep deferred',
        error instanceof Error ? error.name : 'unknown',
      )
    }
  }
  return total
}

function idOf(body: unknown): string | null {
  if (!body || typeof body !== 'object' || !('id' in body)) return null
  const id = (body as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : null
}

async function defaultPipeline(
  records: NativeRecords,
  workspaceId: string,
  actorId: string,
  now: () => Date,
  actorAllowed?: (actorId: string) => Promise<boolean>,
): Promise<{ id: string; stageId: string | null } | null> {
  const listed = await records.run(
    workspaceId,
    { type: 'list', object: 'pipeline', query: EMPTY_LIST },
    nativeContext(actorId, now, 'import:pipelines'),
  )
  if (listed.kind === 'list') {
    const first = listed.body.items.find((item) => idOf(item))
    const id = first ? idOf(first) : null
    if (id && first && typeof first === 'object') {
      const stages = (first as { stages?: unknown }).stages
      const stageId = Array.isArray(stages) ? idOf(stages[0]) : null
      return { id, stageId }
    }
  }
  // The actor could be revoked while the preceding list call is in flight.
  // A subsequent native pipeline CREATE needs a fresh RBAC/account check.
  // Leave pending work untouched if permission has gone away.
  if (actorAllowed && !(await actorAllowed(actorId))) return null

  // Multiple API workers may race to create the initial pipeline. Share a stable
  // workspace-scoped native idempotency key, including after a crash/retry.
  const defaultCommand: Extract<NativeCommand, { type: 'create' }> = {
    type: 'create',
    object: 'pipeline',
    body: { name: 'Основная', stages: [{ name: 'Новые' }] },
  }
  const created = await records.run(
    workspaceId,
    defaultCommand,
    nativeImportContext(workspaceId, 'default-pipeline', actorId, defaultCommand, now),
  )
  const id = created.kind === 'entity' || created.kind === 'replay' ? idOf(created.body) : null
  if (!id) throw new NativeRecordFailure('validation', 'PIPELINE_REQUIRED', {})
  const stages =
    (created.kind === 'entity' || created.kind === 'replay') &&
    created.body &&
    typeof created.body === 'object'
      ? (created.body as { stages?: unknown }).stages
      : null
  return { id, stageId: Array.isArray(stages) ? idOf(stages[0]) : null }
}

function nativeCreate(
  record: WorkRecord,
  pipeline: { id: string; stageId: string | null } | null,
): Extract<NativeCommand, { type: 'create' }> | null {
  if (record.entityType === 'contact') {
    const displayName = record.fields.name || record.email
    if (!displayName) return null
    return {
      type: 'create',
      object: 'contact',
      body: { displayName, ...(record.email ? { email: record.email } : {}) },
    }
  }
  if (record.entityType === 'company') {
    const name = record.fields.name || record.domain
    if (!name) return null
    return {
      type: 'create',
      object: 'company',
      body: { name, ...(record.fields.name && record.domain ? { domain: record.domain } : {}) },
    }
  }
  if (record.entityType === 'deal') {
    if (!pipeline) return null
    const name = record.fields.title || record.fields.name
    if (!name) return null
    const amountMinor = Number(record.fields.amountMinor)
    const currency = record.fields.currency
    return {
      type: 'create',
      object: 'deal',
      body: {
        name,
        pipelineId: pipeline.id,
        ...(pipeline.stageId ? { stageId: pipeline.stageId } : {}),
        ...(Number.isInteger(amountMinor) && currency ? { amountMinor, currency } : {}),
      },
    }
  }
  return null
}
