/**
 * System of record for tasks, notes, activities, imported entities, files,
 * search views, imports, exports, and deterministic duplicates.
 * Stores persist the snapshot. This module decides what is stored.
 */

import type { AuditAction, AuditEntry } from './audit'

export class WorkError extends Error {
  constructor(
    readonly code: string,
    readonly field?: string,
  ) {
    super(code)
    this.name = 'WorkError'
  }
}

export const WORK_ORIGINS = ['user', 'workflow', 'integration', 'system', 'AI'] as const
export type WorkOrigin = (typeof WORK_ORIGINS)[number]

export const TASK_TYPES = [
  'todo',
  'call',
  'email',
  'meeting',
  'message',
  'proposal',
  'deadline',
] as const
export type TaskType = (typeof TASK_TYPES)[number]
export const TASK_STATUSES = ['open', 'completed', 'cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export const TASK_SORTS = ['dueAt', 'updatedAt', 'createdAt', 'title'] as const
export type TaskSort = (typeof TASK_SORTS)[number]
export const REMINDER_MINUTES = [0, 5, 15, 30, 60, 1440] as const
export const RECORD_TYPES = ['contact', 'company', 'deal', 'catalog'] as const
export type RecordType = (typeof RECORD_TYPES)[number]
export const IMPORT_FORMATS = ['csv', 'xlsx', 'xls'] as const
export const EXPORT_FORMATS = ['csv', 'xlsx'] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]
export const KNOWN_ACTIVITY = ['note', 'email', 'call', 'meeting', 'task', 'system'] as const
export const BULK_ACTIONS = [
  'complete',
  'delete',
  'set_owner',
  'set_due',
  'set_type',
  'set_stage',
  'set_tags',
  'set_field',
] as const
export type BulkAction = (typeof BULK_ACTIONS)[number]

const ID = /^[A-Za-z0-9_-]{1,80}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/

export type AuditDraft = Omit<AuditEntry, 'workspaceId'>

export type WorkTask = {
  id: string
  title: string
  body: string | null
  type: TaskType
  status: TaskStatus
  dueAt: string | null
  reminderMinutes: number | null
  ownerId: string | null
  origin: WorkOrigin
  version: number
  createdAt: string
  updatedAt: string
  createdBy: string
}

export type WorkNote = {
  id: string
  body: string
  format: 'plain' | 'rich'
  authorId: string
  version: number
  createdAt: string
  updatedAt: string
}

export type WorkActivity = {
  id: string
  type: string
  recognised: boolean
  occurredAt: string
  title: string | null
  summary: string | null
  actorId: string | null
  origin: WorkOrigin | null
  correlationId: string | null
}

export type WorkLink = { fromType: string; fromId: string; toType: string; toId: string }

export type WorkRecord = {
  id: string
  entityType: RecordType
  externalId: string | null
  email: string | null
  domain: string | null
  sku: string | null
  fields: Record<string, string>
  tags: string[]
  stage: string | null
  version: number
  createdAt: string
  updatedAt: string
}

export type WorkAttachment = {
  id: string
  fileName: string
  contentType: string
  sizeBytes: number
  sha256: string
  contentBase64: string
  createdBy: string
  createdAt: string
}

export type ImportIssue = { row: number | null; field: string | null; code: string }

export type WorkImport = {
  id: string
  status: 'succeeded' | 'partial' | 'failed'
  entityType: string
  mode: string
  format: string
  fileName: string
  acceptedRows: number
  rejectedRows: number
  issues: ImportIssue[]
  createdBy: string
  createdAt: string
}

export type WorkExport = {
  id: string
  status: 'succeeded'
  entityType: string
  format: ExportFormat
  filter: Record<string, string>
  contentBase64: string
  contentType: string
  fileName: string
  createdBy: string
  createdAt: string
}

export type WorkDuplicate = {
  id: string
  entityType: RecordType
  survivorId: string
  duplicateId: string
  fields: string[]
  deterministic: true
  policy: string
  status: 'open' | 'merged' | 'rejected'
  createdAt: string
}

export type WorkDuplicateEvent = {
  id: string
  suggestionId: string
  action: 'merged' | 'rejected'
  actorId: string
  at: string
}

export type WorkView = {
  id: string
  userId: string
  name: string
  target: 'tasks' | 'search' | 'records'
  query: Record<string, string>
  createdAt: string
  updatedAt: string
}

export type WorkIdempotency = {
  key: string
  hash: string
  status: number
  body: unknown
  createdAt: string
}

export type WorkState = {
  tasks: WorkTask[]
  notes: WorkNote[]
  activities: WorkActivity[]
  links: WorkLink[]
  records: WorkRecord[]
  attachments: WorkAttachment[]
  imports: WorkImport[]
  exports: WorkExport[]
  duplicates: WorkDuplicate[]
  duplicateEvents: WorkDuplicateEvent[]
  views: WorkView[]
  idempotency: WorkIdempotency[]
}

/** Who created a task on behalf of a workflow run. Stored as links, activity and audit. */
export type WorkflowProvenance = {
  workflowId: string
  runId: string
  actionId: string
  subjectType: string
  subjectId: string
  correlationId: string | null
}

export const WORKFLOW_LINK_TYPES = { workflow: 'workflow', run: 'workflow_run' } as const

/** Links written by the system, never by a client; a client association replace keeps them. */
export const SYSTEM_LINK_TYPES: readonly string[] = [
  'lead',
  WORKFLOW_LINK_TYPES.workflow,
  WORKFLOW_LINK_TYPES.run,
  'legacy_automation_task',
]

export type WorkContext = { now: string; id: () => string }

export type WorkGateway = {
  read<T>(fn: (engine: WorkEngine) => T): Promise<T>
  commit<T>(
    idempotency: { key: string; hash: string } | null,
    fn: (engine: WorkEngine) => { status: number; body: T },
  ): Promise<{ status: number; body: T }>
}

export async function commitWork<T>(
  load: () => Promise<WorkState>,
  /** `previous` is the state as loaded, so a store can write only the rows that changed. */
  save: (state: WorkState, audits: AuditDraft[], previous: WorkState) => Promise<void>,
  ctx: WorkContext,
  idempotency: { key: string; hash: string } | null,
  fn: (engine: WorkEngine) => { status: number; body: T },
): Promise<{ status: number; body: T }> {
  const loaded = await load()
  if (idempotency) {
    const existing = loaded.idempotency.find((row) => row.key === idempotency.key)
    if (existing) {
      if (existing.hash !== idempotency.hash)
        throw new WorkError('IDEMPOTENCY_CONFLICT', 'idempotency-key')
      return { status: existing.status, body: existing.body as T }
    }
  }
  const engine = new WorkEngine(cloneState(loaded), ctx)
  const outcome = fn(engine)
  const next = engine.snapshot()
  if (idempotency) {
    next.idempotency.push({
      key: idempotency.key,
      hash: idempotency.hash,
      status: outcome.status,
      body: outcome.body,
      createdAt: ctx.now,
    })
  }
  await save(next, engine.audits, loaded)
  return outcome
}

export function emptyWorkState(): WorkState {
  return {
    tasks: [],
    notes: [],
    activities: [],
    links: [],
    records: [],
    attachments: [],
    imports: [],
    exports: [],
    duplicates: [],
    duplicateEvents: [],
    views: [],
    idempotency: [],
  }
}

export type TaskQuery = {
  cursor?: string
  limit?: number
  sort?: TaskSort
  direction?: 'asc' | 'desc'
  status?: TaskStatus
  type?: TaskType
  ownerId?: string
  entityType?: string
  entityId?: string
  dueBefore?: string
  dueAfter?: string
  q?: string
}

export type Page<T> = {
  items: T[]
  page: { nextCursor: string | null; limit: number }
  total: number
}

type Confirmation = { acknowledged?: unknown; consequence?: unknown }

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return null
  return trimmed
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null
}

function confirm(value: unknown) {
  if (!value || typeof value !== 'object')
    throw new WorkError('CONFIRMATION_REQUIRED', 'confirmation')
  const row = value as Confirmation
  const consequence = text(row.consequence, 400)
  if (row.acknowledged !== true || !consequence)
    throw new WorkError('CONFIRMATION_REQUIRED', 'confirmation')
  return consequence
}

function isoOrNull(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    throw new WorkError('VALIDATION_FAILED', 'dueAt')
  return new Date(value).toISOString()
}

function reminder(value: unknown): number | null {
  if (value == null || value === '') return null
  if (typeof value !== 'number' || !Number.isInteger(value))
    throw new WorkError('VALIDATION_FAILED', 'reminderMinutes')
  if (!(REMINDER_MINUTES as readonly number[]).includes(value))
    throw new WorkError('VALIDATION_FAILED', 'reminderMinutes')
  return value
}

function stable(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new WorkError('VALIDATION_FAILED', field)
  return value
}

/** A native CRM id and the imported work row that was projected onto it are the same record. */
function sameRecord(state: WorkState, linkedId: string, entityId: string): boolean {
  if (linkedId === entityId) return true
  const record = state.records.find((item) => item.id === linkedId)
  return record?.fields.nativeId === entityId
}

function linksFor(state: WorkState, type: string, id: string) {
  return state.links.filter((link) => link.fromType === type && link.fromId === id)
}

function replaceLinks(state: WorkState, type: string, id: string, next: WorkLink[]) {
  state.links = state.links.filter((link) => !(link.fromType === type && link.fromId === id))
  state.links.push(...next)
}

function parseAssociations(value: unknown): WorkLink[] {
  if (value == null) return []
  if (!Array.isArray(value) || value.length > 20)
    throw new WorkError('VALIDATION_FAILED', 'associations')
  const allowed = ['contact', 'company', 'deal', 'catalog', 'source', 'task', 'note']
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new WorkError('VALIDATION_FAILED', 'associations')
    const entityType = (item as { entityType?: unknown }).entityType
    const entityId = (item as { entityId?: unknown }).entityId
    if (typeof entityType !== 'string' || !allowed.includes(entityType))
      throw new WorkError('VALIDATION_FAILED', 'associations')
    return { fromType: '', fromId: '', toType: entityType, toId: stable(entityId, 'associations') }
  })
}

function pageOf<T extends { id: string }>(
  items: T[],
  cursor: string | undefined,
  limit: number | undefined,
  rank: (item: T) => string,
): Page<T> {
  const size = limit && limit >= 1 && limit <= 100 ? limit : 25
  const sorted = [...items].sort(
    (a, b) => rank(a).localeCompare(rank(b)) || a.id.localeCompare(b.id),
  )
  const start = cursor ? sorted.findIndex((item) => item.id === cursor) + 1 : 0
  if (cursor && start <= 0) throw new WorkError('VALIDATION_FAILED', 'cursor')
  const slice = sorted.slice(start, start + size)
  const next = sorted[start + size]
  return {
    items: slice,
    page: { nextCursor: next ? next.id : null, limit: size },
    total: sorted.length,
  }
}

function taskRank(sort: TaskSort, direction: 'asc' | 'desc') {
  return (task: WorkTask) => {
    const value =
      sort === 'title'
        ? task.title.toLowerCase()
        : sort === 'dueAt'
          ? (task.dueAt ?? (direction === 'asc' ? '9999' : ''))
          : sort === 'createdAt'
            ? task.createdAt
            : task.updatedAt
    return direction === 'desc' ? invert(value) : value
  }
}

function invert(value: string) {
  return [...value].map((char) => String.fromCharCode(0xffff - char.charCodeAt(0))).join('')
}

function bound(value: string, end: boolean) {
  if (DAY.test(value)) return end ? `${value}T23:59:59.999Z` : `${value}T00:00:00.000Z`
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) throw new WorkError('VALIDATION_FAILED', 'due')
  return new Date(parsed).toISOString()
}

export function filterTasks(state: WorkState, query: TaskQuery): WorkTask[] {
  return state.tasks.filter((task) => {
    if (query.status && task.status !== query.status) return false
    if (query.type && task.type !== query.type) return false
    if (query.ownerId && task.ownerId !== query.ownerId) return false
    if (
      query.q &&
      !`${task.title} ${task.body ?? ''}`.toLowerCase().includes(query.q.toLowerCase())
    )
      return false
    if (query.dueAfter && (!task.dueAt || task.dueAt < bound(query.dueAfter, false))) return false
    if (query.dueBefore && (!task.dueAt || task.dueAt > bound(query.dueBefore, true))) return false
    if (query.entityType || query.entityId) {
      const linked = linksFor(state, 'task', task.id).some(
        (link) =>
          (!query.entityType || link.toType === query.entityType) &&
          (!query.entityId || sameRecord(state, link.toId, query.entityId)),
      )
      if (!linked) return false
    }
    return true
  })
}

export type TaskAnalytics = {
  availability: 'DERIVED'
  reason: null
  computedFrom: 'stored_tasks'
  total: number
  byStatus: Record<TaskStatus, number>
  byOwner: Array<{ ownerId: string | null; count: number }>
  byDue: { overdue: number; today: number; later: number; none: number }
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds. */
function zoneOffset(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant))
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value)
  const local = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  )
  return local - Math.floor(instant / 1000) * 1000
}

/** The UTC instant at which the next calendar day of `timeZone` begins. */
export function nextLocalMidnight(now: string, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now))
  const midnight = Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60_000
  // Two passes settle the offset across a daylight-saving change.
  const first = midnight - zoneOffset(midnight, timeZone)
  return new Date(midnight - zoneOffset(first, timeZone)).toISOString()
}

/** "Today" is the workspace's calendar day, not the UTC one. */
export function taskAnalytics(
  tasks: readonly WorkTask[],
  now: string,
  timeZone = 'UTC',
): TaskAnalytics {
  const byStatus: Record<TaskStatus, number> = { open: 0, completed: 0, cancelled: 0 }
  const owners = new Map<string, number>()
  const byDue = { overdue: 0, today: 0, later: 0, none: 0 }
  const tomorrow = nextLocalMidnight(now, timeZone)
  for (const task of tasks) {
    byStatus[task.status] += 1
    const key = task.ownerId ?? ''
    owners.set(key, (owners.get(key) ?? 0) + 1)
    if (task.status !== 'open') continue
    if (!task.dueAt) byDue.none += 1
    else if (task.dueAt < now) byDue.overdue += 1
    else if (task.dueAt < tomorrow) byDue.today += 1
    else byDue.later += 1
  }
  return {
    availability: 'DERIVED',
    reason: null,
    computedFrom: 'stored_tasks',
    total: tasks.length,
    byStatus,
    byOwner: [...owners.entries()]
      .map(([ownerId, count]) => ({ ownerId: ownerId || null, count }))
      .sort((a, b) => (a.ownerId ?? '').localeCompare(b.ownerId ?? '')),
    byDue,
  }
}

function audit(
  ctx: WorkContext,
  action: AuditAction,
  targetType: string,
  targetId: string,
  actorId: string,
  details: AuditEntry['details'],
): AuditDraft {
  return { id: ctx.id(), actorId, action, targetType, targetId, at: ctx.now, details }
}

/**
 * Appends one history entry. It is pinned to its subject and to every record the subject belongs
 * to right now, so the record's timeline keeps it even after the task or note is deleted.
 */
function activity(
  state: WorkState,
  ctx: WorkContext,
  input: Omit<WorkActivity, 'id' | 'occurredAt' | 'recognised'> & { type: string },
  subject?: { type: string; id: string },
) {
  const row: WorkActivity = {
    id: ctx.id(),
    type: input.type,
    recognised: (KNOWN_ACTIVITY as readonly string[]).includes(input.type),
    occurredAt: ctx.now,
    title: input.title,
    summary: input.summary,
    actorId: input.actorId,
    origin: input.origin,
    correlationId: input.correlationId,
  }
  state.activities.push(row)
  if (!subject) return row
  const targets = [
    { toType: subject.type, toId: subject.id },
    ...linksFor(state, subject.type, subject.id)
      .filter((link) => link.toType !== 'task' && link.toType !== 'note')
      .map((link) => ({ toType: link.toType, toId: link.toId })),
  ]
  for (const target of targets)
    if (
      !state.links.some(
        (link) =>
          link.fromType === 'activity' &&
          link.fromId === row.id &&
          link.toType === target.toType &&
          link.toId === target.toId,
      )
    )
      state.links.push({ fromType: 'activity', fromId: row.id, ...target })
  return row
}

export class WorkEngine {
  readonly audits: AuditDraft[] = []
  /** Contact, company and deal rows inserted by the current import. Catalog stays local. */
  private imported: WorkRecord[] = []

  constructor(
    private state: WorkState,
    private readonly ctx: WorkContext,
  ) {}

  snapshot(): WorkState {
    return this.state
  }

  listTasks(
    query: TaskQuery,
  ): Page<WorkTask & { associations: Array<{ entityType: string; entityId: string }> }> {
    const sort = query.sort ?? 'dueAt'
    const direction = query.direction ?? 'asc'
    const page = pageOf(
      filterTasks(this.state, query),
      query.cursor,
      query.limit,
      taskRank(sort, direction),
    )
    // Each row says what it is linked to, so a board can show every deal's next task in one call.
    return {
      ...page,
      items: page.items.map((task) => ({
        ...task,
        associations: publicLinks(linksFor(this.state, 'task', task.id)),
      })),
    }
  }

  analytics(timeZone?: string): TaskAnalytics {
    return taskAnalytics(this.state.tasks, this.ctx.now, timeZone)
  }

  calendar(from: string, to: string): WorkTask[] {
    const start = bound(from, false)
    const end = bound(to, true)
    if (start > end) throw new WorkError('VALIDATION_FAILED', 'from')
    return this.state.tasks
      .filter((task) => task.dueAt && task.dueAt >= start && task.dueAt <= end)
      .sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''))
  }

  getTask(id: string) {
    return this.state.tasks.find((task) => task.id === id) ?? null
  }

  createTask(input: Record<string, unknown>, actorId: string, provenance?: WorkflowProvenance) {
    const title = text(input.title, 200)
    if (!title) throw new WorkError('VALIDATION_FAILED', 'title')
    const type = oneOf(input.type ?? 'todo', TASK_TYPES)
    if (!type) throw new WorkError('VALIDATION_FAILED', 'type')
    const status = oneOf(input.status ?? 'open', TASK_STATUSES)
    if (!status) throw new WorkError('VALIDATION_FAILED', 'status')
    const origin = provenance ? 'workflow' : oneOf(input.origin ?? 'user', WORK_ORIGINS)
    // A workflow task without a run is a forged provenance claim.
    if (!origin || (origin === 'workflow' && !provenance))
      throw new WorkError('VALIDATION_FAILED', 'origin')
    const ownerId =
      input.ownerId == null || input.ownerId === '' ? null : stable(input.ownerId, 'ownerId')
    const task: WorkTask = {
      id: this.ctx.id(),
      title,
      body: input.body == null || input.body === '' ? null : text(input.body, 4000),
      type,
      status,
      dueAt: isoOrNull(input.dueAt),
      reminderMinutes: reminder(input.reminderMinutes),
      ownerId,
      origin,
      version: 1,
      createdAt: this.ctx.now,
      updatedAt: this.ctx.now,
      createdBy: actorId,
    }
    if (task.body === null && input.body != null && input.body !== '')
      throw new WorkError('VALIDATION_FAILED', 'body')
    this.state.tasks.push(task)
    const associations = parseAssociations(input.associations).map((link) => ({
      ...link,
      fromType: 'task',
      fromId: task.id,
    }))
    if (provenance) {
      for (const [toType, toId] of [
        [provenance.subjectType, provenance.subjectId],
        [WORKFLOW_LINK_TYPES.workflow, provenance.workflowId],
        [WORKFLOW_LINK_TYPES.run, provenance.runId],
      ] as const) {
        if (!associations.some((link) => link.toType === toType && link.toId === toId))
          associations.push({ fromType: 'task', fromId: task.id, toType, toId })
      }
    }
    this.state.links.push(...associations)
    activity(
      this.state,
      this.ctx,
      {
        type: 'task',
        title: task.title,
        summary: 'created',
        actorId,
        origin,
        correlationId: provenance ? (provenance.correlationId ?? provenance.runId) : null,
      },
      { type: 'task', id: task.id },
    )
    this.audits.push(
      audit(this.ctx, 'work_task_created', 'task', task.id, actorId, {
        origin,
        type: task.type,
        ...(provenance
          ? {
              workflowId: provenance.workflowId,
              runId: provenance.runId,
              actionId: provenance.actionId,
              subjectType: provenance.subjectType,
              subjectId: provenance.subjectId,
              correlationId: provenance.correlationId,
            }
          : {}),
      }),
    )
    return { task, associations: publicLinks(associations), audit: this.audits.at(-1) ?? null }
  }

  updateTask(id: string, input: Record<string, unknown>, actorId: string) {
    const task = this.requireTask(id)
    if (input.version !== task.version) throw new WorkError('CONFLICT', 'version')
    const before = { ...task }
    const linksBefore = JSON.stringify(linksFor(this.state, 'task', task.id))
    if ('title' in input) {
      const title = text(input.title, 200)
      if (!title) throw new WorkError('VALIDATION_FAILED', 'title')
      task.title = title
    }
    if ('body' in input)
      task.body = input.body == null || input.body === '' ? null : text(input.body, 4000)
    if ('type' in input) {
      const type = oneOf(input.type, TASK_TYPES)
      if (!type) throw new WorkError('VALIDATION_FAILED', 'type')
      task.type = type
    }
    if ('status' in input) {
      const status = oneOf(input.status, TASK_STATUSES)
      if (!status) throw new WorkError('VALIDATION_FAILED', 'status')
      task.status = status
    }
    if ('dueAt' in input) task.dueAt = isoOrNull(input.dueAt)
    if ('reminderMinutes' in input) task.reminderMinutes = reminder(input.reminderMinutes)
    if ('ownerId' in input)
      task.ownerId =
        input.ownerId == null || input.ownerId === '' ? null : stable(input.ownerId, 'ownerId')
    if ('associations' in input) {
      // Clients replace only the associations they can set; provenance links are kept.
      const system = linksFor(this.state, 'task', task.id).filter((link) =>
        SYSTEM_LINK_TYPES.includes(link.toType),
      )
      replaceLinks(this.state, 'task', task.id, [
        ...system,
        ...parseAssociations(input.associations).map((link) => ({
          ...link,
          fromType: 'task',
          fromId: task.id,
        })),
      ])
    }
    task.version += 1
    task.updatedAt = this.ctx.now
    const fields = (
      ['title', 'body', 'type', 'status', 'dueAt', 'reminderMinutes', 'ownerId'] as const
    )
      .filter((field) => before[field] !== task[field])
      .map(String)
    if (JSON.stringify(linksFor(this.state, 'task', task.id)) !== linksBefore)
      fields.push('associations')
    // A status change reads as completed / reopened on the timeline, anything else as updated.
    const summary =
      before.status !== task.status && task.status === 'completed'
        ? 'completed'
        : before.status !== task.status && task.status === 'open'
          ? 'reopened'
          : before.status !== task.status && task.status === 'cancelled'
            ? 'cancelled'
            : fields.length
              ? `updated: ${fields.join(', ')}`
              : null
    if (summary)
      activity(
        this.state,
        this.ctx,
        { type: 'task', title: task.title, summary, actorId, origin: 'user', correlationId: null },
        { type: 'task', id: task.id },
      )
    this.audits.push(
      audit(this.ctx, 'work_task_updated', 'task', task.id, actorId, {
        version: task.version,
        fields: fields.join(','),
      }),
    )
    return { task, audit: this.audits.at(-1) ?? null }
  }

  completeTask(id: string, actorId: string, provenance?: WorkflowProvenance) {
    const task = this.requireTask(id)
    if (provenance && task.status === 'completed') return { task, audit: null }
    task.status = 'completed'
    task.version += 1
    task.updatedAt = this.ctx.now
    activity(
      this.state,
      this.ctx,
      {
        type: 'task',
        title: task.title,
        summary: 'completed',
        actorId,
        origin: provenance ? 'workflow' : 'user',
        correlationId: provenance ? (provenance.correlationId ?? provenance.runId) : null,
      },
      { type: 'task', id: task.id },
    )
    this.audits.push(
      audit(this.ctx, 'work_task_completed', 'task', task.id, actorId, {
        version: task.version,
        ...(provenance
          ? {
              origin: 'workflow',
              workflowId: provenance.workflowId,
              runId: provenance.runId,
              actionId: provenance.actionId,
            }
          : {}),
      }),
    )
    return { task, audit: this.audits.at(-1) ?? null }
  }

  deleteTask(id: string, input: Record<string, unknown>, actorId: string) {
    confirm(input.confirmation)
    const task = this.requireTask(id)
    activity(
      this.state,
      this.ctx,
      {
        type: 'task',
        title: task.title,
        summary: 'deleted',
        actorId,
        origin: 'user',
        correlationId: null,
      },
      { type: 'task', id },
    )
    this.state.tasks = this.state.tasks.filter((item) => item.id !== id)
    this.state.links = this.state.links.filter(
      (link) => !(link.fromType === 'task' && link.fromId === id),
    )
    this.audits.push(
      audit(this.ctx, 'work_task_deleted', 'task', id, actorId, { title: task.title }),
    )
    return { audit: this.audits.at(-1) ?? null }
  }

  listNotes(entityType: string, entityId: string, cursor?: string, limit?: number): Page<WorkNote> {
    const ids = new Set(
      this.state.links
        .filter(
          (link) =>
            link.fromType === 'note' &&
            link.toType === entityType &&
            sameRecord(this.state, link.toId, entityId),
        )
        .map((link) => link.fromId),
    )
    return pageOf(
      this.state.notes.filter((note) => ids.has(note.id)),
      cursor,
      limit,
      (note) => invert(note.updatedAt),
    )
  }

  createNote(input: Record<string, unknown>, actorId: string) {
    const body = text(input.body, 8000)
    if (!body) throw new WorkError('VALIDATION_FAILED', 'body')
    const format = input.format === 'rich' ? 'rich' : 'plain'
    if (format === 'rich' && /<[^>]+>/.test(body)) throw new WorkError('VALIDATION_FAILED', 'body')
    const associations = parseAssociations(input.associations)
    if (associations.length === 0) throw new WorkError('VALIDATION_FAILED', 'associations')
    const note: WorkNote = {
      id: this.ctx.id(),
      body,
      format,
      authorId: actorId,
      version: 1,
      createdAt: this.ctx.now,
      updatedAt: this.ctx.now,
    }
    this.state.notes.push(note)
    const stored = associations.map((link) => ({ ...link, fromType: 'note', fromId: note.id }))
    this.state.links.push(...stored)
    activity(
      this.state,
      this.ctx,
      {
        type: 'note',
        title: null,
        summary: body.slice(0, 180),
        actorId,
        origin: 'user',
        correlationId: null,
      },
      { type: 'note', id: note.id },
    )
    this.audits.push(audit(this.ctx, 'work_note_created', 'note', note.id, actorId, { format }))
    return { note, audit: this.audits.at(-1) ?? null }
  }

  updateNote(id: string, input: Record<string, unknown>, actorId: string) {
    const note = this.state.notes.find((item) => item.id === id)
    if (!note) throw new WorkError('NOT_FOUND', 'noteId')
    if (input.version !== note.version) throw new WorkError('CONFLICT', 'version')
    const body = text(input.body, 8000)
    if (!body) throw new WorkError('VALIDATION_FAILED', 'body')
    const format = input.format === 'rich' ? 'rich' : note.format
    if (format === 'rich' && /<[^>]+>/.test(body)) throw new WorkError('VALIDATION_FAILED', 'body')
    const edited = note.body !== body
    note.body = body
    note.format = format
    note.version += 1
    note.updatedAt = this.ctx.now
    if (edited)
      activity(
        this.state,
        this.ctx,
        {
          type: 'note',
          title: null,
          summary: 'edited',
          actorId,
          origin: 'user',
          correlationId: null,
        },
        { type: 'note', id: note.id },
      )
    this.audits.push(
      audit(this.ctx, 'work_note_updated', 'note', note.id, actorId, { version: note.version }),
    )
    return { note, audit: this.audits.at(-1) ?? null }
  }

  deleteNote(id: string, input: Record<string, unknown>, actorId: string) {
    confirm(input.confirmation)
    const note = this.state.notes.find((item) => item.id === id)
    if (!note) throw new WorkError('NOT_FOUND', 'noteId')
    activity(
      this.state,
      this.ctx,
      {
        type: 'note',
        title: null,
        summary: 'deleted',
        actorId,
        origin: 'user',
        correlationId: null,
      },
      { type: 'note', id },
    )
    this.state.notes = this.state.notes.filter((item) => item.id !== id)
    this.state.links = this.state.links.filter(
      (link) => !(link.fromType === 'note' && link.fromId === id),
    )
    this.audits.push(
      audit(this.ctx, 'work_note_deleted', 'note', id, actorId, { format: note.format }),
    )
    return { audit: this.audits.at(-1) ?? null }
  }

  listActivities(
    entityType: string,
    entityId: string,
    cursor?: string,
    limit?: number,
  ): Page<WorkActivity> {
    const ids = new Set(
      this.state.links
        .filter(
          (link) =>
            link.fromType === 'activity' &&
            link.toType === entityType &&
            sameRecord(this.state, link.toId, entityId),
        )
        .map((link) => link.fromId),
    )
    for (const link of this.state.links) {
      if (
        link.toType === entityType &&
        sameRecord(this.state, link.toId, entityId) &&
        (link.fromType === 'task' || link.fromType === 'note')
      ) {
        const related = this.state.links.filter(
          (item) =>
            item.fromType === 'activity' &&
            item.toType === link.fromType &&
            item.toId === link.fromId,
        )
        for (const item of related) ids.add(item.fromId)
      }
    }
    return pageOf(
      this.state.activities.filter((item) => ids.has(item.id)),
      cursor,
      limit,
      (item) => invert(item.occurredAt),
    )
  }

  recordActivity(input: Record<string, unknown>, actorId: string) {
    const type = text(input.type, 40)
    if (!type) throw new WorkError('VALIDATION_FAILED', 'type')
    const origin = oneOf(input.origin ?? 'system', WORK_ORIGINS)
    if (!origin) throw new WorkError('VALIDATION_FAILED', 'origin')
    const associations = parseAssociations(input.associations)
    if (associations.length === 0) throw new WorkError('VALIDATION_FAILED', 'associations')
    const row: WorkActivity = {
      id: this.ctx.id(),
      type,
      recognised: (KNOWN_ACTIVITY as readonly string[]).includes(type),
      occurredAt:
        typeof input.occurredAt === 'string'
          ? (isoOrNull(input.occurredAt) ?? this.ctx.now)
          : this.ctx.now,
      title: text(input.title, 200),
      summary: text(input.summary, 2000),
      actorId,
      origin,
      correlationId: text(input.correlationId, 80),
    }
    this.state.activities.push(row)
    for (const link of associations)
      this.state.links.push({
        fromType: 'activity',
        fromId: row.id,
        toType: link.toType,
        toId: link.toId,
      })
    this.audits.push(
      audit(this.ctx, 'work_activity_recorded', 'activity', row.id, actorId, { type, origin }),
    )
    return { activity: row, audit: this.audits.at(-1) ?? null }
  }

  addAttachment(input: {
    fileName: string
    contentType: string
    contentBase64: string
    sha256: string
    entityType: string
    entityId: string
    actorId: string
  }) {
    const allowed = new Set([
      'text/plain',
      'text/csv',
      'application/pdf',
      'image/png',
      'image/jpeg',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ])
    if (!allowed.has(input.contentType)) throw new WorkError('VALIDATION_FAILED', 'contentType')
    const fileName = text(input.fileName, 200)
    if (!fileName) throw new WorkError('VALIDATION_FAILED', 'fileName')
    if (!/^[A-Za-z0-9+/=\s]+$/.test(input.contentBase64))
      throw new WorkError('VALIDATION_FAILED', 'contentBase64')
    const bytes = Math.floor(
      (input.contentBase64.replace(/\s/g, '').replace(/=+$/, '').length * 3) / 4,
    )
    if (bytes < 1 || bytes > 2_000_000) throw new WorkError('VALIDATION_FAILED', 'contentBase64')
    if (!/^[a-f0-9]{64}$/.test(input.sha256)) throw new WorkError('VALIDATION_FAILED', 'sha256')
    const entityType = text(input.entityType, 40)
    const entityId = stable(input.entityId, 'entityId')
    if (!entityType) throw new WorkError('VALIDATION_FAILED', 'entityType')
    const attachment: WorkAttachment = {
      id: this.ctx.id(),
      fileName,
      contentType: input.contentType,
      sizeBytes: bytes,
      sha256: input.sha256,
      contentBase64: input.contentBase64.replace(/\s/g, ''),
      createdBy: input.actorId,
      createdAt: this.ctx.now,
    }
    this.state.attachments.push(attachment)
    this.state.links.push({
      fromType: 'attachment',
      fromId: attachment.id,
      toType: entityType,
      toId: entityId,
    })
    activity(
      this.state,
      this.ctx,
      {
        type: 'system',
        title: fileName,
        summary: 'attachment',
        actorId: input.actorId,
        origin: 'user',
        correlationId: null,
      },
      { type: 'attachment', id: attachment.id },
    )
    this.audits.push(
      audit(this.ctx, 'work_attachment_stored', 'attachment', attachment.id, input.actorId, {
        fileName,
        sizeBytes: bytes,
        entityType,
        entityId,
      }),
    )
    const meta = omitBase64(attachment)
    return { attachment: meta, audit: this.audits.at(-1) ?? null }
  }

  listAttachments(entityType: string, entityId: string) {
    const ids = new Set(
      this.state.links
        .filter(
          (link) =>
            link.fromType === 'attachment' &&
            link.toType === entityType &&
            sameRecord(this.state, link.toId, entityId),
        )
        .map((link) => link.fromId),
    )
    return this.state.attachments.filter((item) => ids.has(item.id)).map((item) => omitBase64(item))
  }

  readAttachment(id: string) {
    const attachment = this.state.attachments.find((item) => item.id === id)
    if (!attachment) throw new WorkError('NOT_FOUND', 'attachmentId')
    return attachment
  }

  search(q: string, types: string[] | null): Array<{ type: string; items: SearchHit[] }> {
    const needle = q.trim().toLowerCase()
    if (needle.length < 1 || needle.length > 200) throw new WorkError('VALIDATION_FAILED', 'q')
    const wanted = types ?? ['task', 'note', 'contact', 'company', 'deal', 'catalog']
    const groups: Array<{ type: string; items: SearchHit[] }> = []
    if (wanted.includes('task')) {
      groups.push({
        type: 'task',
        items: this.state.tasks
          .filter((task) => `${task.title} ${task.body ?? ''}`.toLowerCase().includes(needle))
          .slice(0, 20)
          .map((task) => ({
            id: task.id,
            type: 'task',
            title: task.title,
            subtitle: task.status,
            href: `/work/tasks/${task.id}`,
          })),
      })
    }
    if (wanted.includes('note')) {
      groups.push({
        type: 'note',
        items: this.state.notes
          .filter((note) => note.body.toLowerCase().includes(needle))
          .slice(0, 20)
          .map((note) => {
            const link = linksFor(this.state, 'note', note.id)[0]
            return {
              id: note.id,
              type: 'note',
              title: note.body.slice(0, 80),
              subtitle: note.format,
              href: link ? `/work/records/${link.toType}/${link.toId}` : '/work',
            }
          }),
      })
    }
    for (const entityType of RECORD_TYPES) {
      if (!wanted.includes(entityType)) continue
      groups.push({
        type: entityType,
        items: this.state.records
          .filter(
            (record) => record.entityType === entityType && recordText(record).includes(needle),
          )
          .slice(0, 20)
          .map((record) => ({
            id: record.fields.nativeId || record.id,
            type: entityType,
            title:
              record.fields.name || record.fields.title || record.email || record.sku || record.id,
            subtitle: record.email ?? record.domain ?? record.sku,
            href: record.fields.nativeId
              ? `/records/${entityType === 'contact' ? 'people' : entityType === 'company' ? 'organizations' : 'deals'}/${record.fields.nativeId}`
              : `/work/records/${entityType}/${record.id}`,
          })),
      })
    }
    return groups
  }

  listViews(userId: string) {
    return this.state.views.filter((view) => view.userId === userId)
  }

  saveView(input: Record<string, unknown>, userId: string) {
    const name = text(input.name, 80)
    const target = oneOf(input.target, ['tasks', 'search', 'records'] as const)
    if (!name || !target) throw new WorkError('VALIDATION_FAILED', 'name')
    if (!input.query || typeof input.query !== 'object' || Array.isArray(input.query))
      throw new WorkError('VALIDATION_FAILED', 'query')
    const query: Record<string, string> = {}
    for (const [key, value] of Object.entries(input.query)) {
      if (
        !/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key) ||
        typeof value !== 'string' ||
        value.length > 200
      )
        throw new WorkError('VALIDATION_FAILED', 'query')
      query[key] = value
    }
    const existing = this.state.views.find((view) => view.id === input.id && view.userId === userId)
    if (typeof input.id === 'string' && input.id && !existing)
      throw new WorkError('NOT_FOUND', 'viewId')
    const view: WorkView = {
      id: existing?.id ?? this.ctx.id(),
      userId,
      name,
      target,
      query,
      createdAt: existing?.createdAt ?? this.ctx.now,
      updatedAt: this.ctx.now,
    }
    this.state.views = this.state.views.filter((item) => item.id !== view.id)
    this.state.views.push(view)
    this.audits.push(audit(this.ctx, 'work_view_saved', 'view', view.id, userId, { target }))
    return { view, audit: this.audits.at(-1) ?? null }
  }

  deleteView(id: string, userId: string, input: Record<string, unknown>) {
    confirm(input.confirmation)
    const view = this.state.views.find((item) => item.id === id && item.userId === userId)
    if (!view) throw new WorkError('NOT_FOUND', 'viewId')
    this.state.views = this.state.views.filter((item) => item.id !== id)
    this.audits.push(
      audit(this.ctx, 'work_view_deleted', 'view', id, userId, { target: view.target }),
    )
    return { audit: this.audits.at(-1) ?? null }
  }

  importRows(input: ImportInput) {
    this.imported = []
    const issues: ImportIssue[] = []
    let accepted = 0
    let rejected = 0
    const accept = () => {
      accepted += 1
    }
    const reject = (row: number, field: string | null, code: string) => {
      rejected += 1
      issues.push({ row, field, code })
    }
    input.rows.forEach((row, index) => {
      const rowNumber = index + 2
      if (input.mode === 'contact_and_deal') this.importCombined(row, rowNumber, accept, reject)
      else if (input.entityType === 'catalog') this.importCatalog(row, rowNumber, accept, reject)
      else this.importEntity(input.entityType, row, rowNumber, accept, reject)
    })
    // The Work write is not native CRM success. Keep a pending projection partial.
    const needsNativeProjection = input.nativeProjection === true && this.imported.length > 0
    const status =
      accepted === 0 ? 'failed' : rejected > 0 || needsNativeProjection ? 'partial' : 'succeeded'
    const job: WorkImport = {
      id: this.ctx.id(),
      status,
      entityType: input.entityType,
      mode: input.mode,
      format: input.format,
      fileName: input.fileName,
      acceptedRows: accepted,
      rejectedRows: rejected,
      issues,
      createdBy: input.actorId,
      createdAt: this.ctx.now,
    }
    this.state.imports.push(job)
    if (needsNativeProjection) {
      for (const record of this.imported)
        this.state.links.push({
          fromType: 'import_projection',
          fromId: job.id,
          toType: 'record',
          toId: record.id,
        })
    }
    this.audits.push(
      audit(this.ctx, 'work_import_finished', 'import', job.id, input.actorId, {
        status,
        acceptedRows: accepted,
        rejectedRows: rejected,
        format: input.format,
      }),
    )
    return { job, created: this.imported, audit: this.audits.at(-1) ?? null }
  }

  /** Records the native CRM id on an imported work row so tasks and search share that record. */
  rememberNative(workId: string, nativeId: string) {
    const record = this.state.records.find((item) => item.id === workId)
    if (!record || !nativeId) return null
    record.fields = { ...record.fields, nativeId }
    record.version += 1
    record.updatedAt = this.ctx.now
    return record
  }

  failedImport(input: {
    format: string
    fileName: string
    entityType: string
    mode: string
    code: string
    actorId: string
  }) {
    const job: WorkImport = {
      id: this.ctx.id(),
      status: 'failed',
      entityType: input.entityType,
      mode: input.mode,
      format: input.format,
      fileName: input.fileName,
      acceptedRows: 0,
      rejectedRows: 0,
      issues: [{ row: null, field: null, code: input.code }],
      createdBy: input.actorId,
      createdAt: this.ctx.now,
    }
    this.state.imports.push(job)
    this.audits.push(
      audit(this.ctx, 'work_import_finished', 'import', job.id, input.actorId, {
        status: 'failed',
        code: input.code,
      }),
    )
    return { job, created: [] as WorkRecord[], audit: this.audits.at(-1) ?? null }
  }

  /** Persistent outbox: import↔work-record links are committed with the job. */
  pendingNativeImportProjections(limit = 50, onlyJobId?: string) {
    const pending: Array<{ jobId: string; record: WorkRecord; actorId: string }> = []
    for (const link of this.state.links) {
      if (pending.length >= limit) break
      if (
        link.fromType !== 'import_projection' ||
        link.toType !== 'record' ||
        (onlyJobId && link.fromId !== onlyJobId)
      )
        continue
      const job = this.state.imports.find((item) => item.id === link.fromId)
      if (!job || job.status !== 'partial') continue
      const record = this.state.records.find((item) => item.id === link.toId)
      if (record && !record.fields.nativeId) {
        pending.push({ jobId: job.id, record, actorId: job.createdBy })
      }
    }
    return pending
  }

  /** A stable native CRM identity must be persisted before reporting success. */
  completeNativeImportProjection(jobId: string, workId: string, nativeId: string) {
    const job = this.state.imports.find((item) => item.id === jobId)
    const link = this.state.links.find(
      (item) =>
        item.fromType === 'import_projection' &&
        item.fromId === jobId &&
        item.toType === 'record' &&
        item.toId === workId,
    )
    if (!job || !link || !nativeId) throw new WorkError('NOT_FOUND', 'importProjection')
    const record = this.state.records.find((item) => item.id === workId)
    if (!record || (record.fields.nativeId && record.fields.nativeId !== nativeId))
      throw new WorkError('CONFLICT', 'nativeId')
    if (!record.fields.nativeId) this.rememberNative(workId, nativeId)
    this.finalizeNativeImportProjection(jobId)
    return job
  }

  /** Terminal validation failures remain explicitly partial, not endlessly retried. */
  rejectNativeImportProjection(jobId: string, workId: string, code: string) {
    const job = this.state.imports.find((item) => item.id === jobId)
    const link = this.state.links.find(
      (item) =>
        item.fromType === 'import_projection' &&
        item.fromId === jobId &&
        item.toType === 'record' &&
        item.toId === workId,
    )
    if (!job || !link) throw new WorkError('NOT_FOUND', 'importProjection')
    link.toType = 'native_projection_failed'
    if (!job.issues.some((issue) => issue.field === workId && issue.code === code)) {
      job.issues.push({ row: null, field: workId, code })
    }
    this.finalizeNativeImportProjection(jobId)
    return job
  }

  private finalizeNativeImportProjection(jobId: string) {
    const job = this.state.imports.find((item) => item.id === jobId)
    if (!job) return
    const links = this.state.links.filter(
      (link) => link.fromType === 'import_projection' && link.fromId === jobId,
    )
    const remaining = links.some(
      (link) =>
        link.toType === 'record' &&
        !this.state.records.find((item) => item.id === link.toId)?.fields.nativeId,
    )
    if (remaining) {
      job.status = 'partial'
      return
    }
    const failed = links.some((link) => link.toType === 'native_projection_failed')
    job.status = failed || job.rejectedRows > 0 ? 'partial' : 'succeeded'
  }

  getImport(id: string) {
    return this.state.imports.find((job) => job.id === id) ?? null
  }

  prepareExport(entityType: string, filter: Record<string, string>) {
    if (entityType === 'task') {
      const rows = filterTasks(this.state, filter as TaskQuery)
      return {
        columns: ['id', 'title', 'type', 'status', 'dueAt', 'ownerId', 'origin'],
        rows: rows.map((task) => [
          task.id,
          task.title,
          task.type,
          task.status,
          task.dueAt ?? '',
          task.ownerId ?? '',
          task.origin,
        ]),
      }
    }
    if (!oneOf(entityType, RECORD_TYPES)) throw new WorkError('VALIDATION_FAILED', 'entityType')
    const needle = (filter.q ?? '').toLowerCase()
    const records = this.state.records.filter(
      (record) =>
        record.entityType === entityType && (!needle || recordText(record).includes(needle)),
    )
    return {
      columns: [
        'id',
        'entityType',
        'name',
        'email',
        'domain',
        'sku',
        'stage',
        'tags',
        'externalId',
      ],
      rows: records.map((record) => [
        record.id,
        record.entityType,
        record.fields.name ?? record.fields.title ?? '',
        record.email ?? '',
        record.domain ?? '',
        record.sku ?? '',
        record.stage ?? '',
        record.tags.join('|'),
        record.externalId ?? '',
      ]),
    }
  }

  saveExport(input: {
    entityType: string
    format: ExportFormat
    filter: Record<string, string>
    contentBase64: string
    contentType: string
    fileName: string
    actorId: string
  }) {
    const job: WorkExport = {
      id: this.ctx.id(),
      status: 'succeeded',
      entityType: input.entityType,
      format: input.format,
      filter: input.filter,
      contentBase64: input.contentBase64,
      contentType: input.contentType,
      fileName: input.fileName,
      createdBy: input.actorId,
      createdAt: this.ctx.now,
    }
    this.state.exports.push(job)
    this.audits.push(
      audit(this.ctx, 'work_export_created', 'export', job.id, input.actorId, {
        format: input.format,
        entityType: input.entityType,
      }),
    )
    const meta = omitBase64(job)
    return { job: meta, audit: this.audits.at(-1) ?? null }
  }

  readExport(id: string) {
    const job = this.state.exports.find((item) => item.id === id)
    if (!job) throw new WorkError('NOT_FOUND', 'exportId')
    return job
  }

  listDuplicates(entityType?: string) {
    return this.state.duplicates.filter(
      (item) => item.status === 'open' && (!entityType || item.entityType === entityType),
    )
  }

  listDuplicateHistory(entityType?: string) {
    const ids = new Set(
      this.state.duplicates
        .filter((item) => !entityType || item.entityType === entityType)
        .map((item) => item.id),
    )
    return this.state.duplicateEvents.filter((event) => ids.has(event.suggestionId))
  }

  mergeDuplicate(id: string, input: Record<string, unknown>, actorId: string) {
    const consequence = confirm(input.confirmation)
    const suggestion = this.state.duplicates.find((item) => item.id === id)
    if (!suggestion) throw new WorkError('NOT_FOUND', 'suggestionId')
    if (suggestion.deterministic !== true) throw new WorkError('NOT_DETERMINISTIC', 'suggestionId')
    if (suggestion.status !== 'open') throw new WorkError('CONFLICT', 'status')
    const survivor = this.state.records.find((record) => record.id === suggestion.survivorId)
    const duplicate = this.state.records.find((record) => record.id === suggestion.duplicateId)
    if (!survivor || !duplicate) throw new WorkError('NOT_FOUND', 'record')
    if (input.survivorId !== survivor.id || input.duplicateId !== duplicate.id)
      throw new WorkError('VALIDATION_FAILED', 'survivorId')
    this.state.links = this.state.links.map((link) =>
      link.toId === duplicate.id
        ? { ...link, toId: survivor.id, toType: survivor.entityType }
        : link,
    )
    this.state.records = this.state.records.filter((record) => record.id !== duplicate.id)
    suggestion.status = 'merged'
    this.state.duplicateEvents.push({
      id: this.ctx.id(),
      suggestionId: suggestion.id,
      action: 'merged',
      actorId,
      at: this.ctx.now,
    })
    this.audits.push(
      audit(this.ctx, 'work_duplicate_merged', 'duplicate', suggestion.id, actorId, {
        survivorId: survivor.id,
        duplicateId: duplicate.id,
        consequence,
      }),
    )
    return { suggestion, audit: this.audits.at(-1) ?? null }
  }

  rejectDuplicate(id: string, input: Record<string, unknown>, actorId: string) {
    const consequence = confirm(input.confirmation)
    const suggestion = this.state.duplicates.find((item) => item.id === id)
    if (!suggestion) throw new WorkError('NOT_FOUND', 'suggestionId')
    if (suggestion.status !== 'open') throw new WorkError('CONFLICT', 'status')
    suggestion.status = 'rejected'
    this.state.duplicateEvents.push({
      id: this.ctx.id(),
      suggestionId: suggestion.id,
      action: 'rejected',
      actorId,
      at: this.ctx.now,
    })
    this.audits.push(
      audit(this.ctx, 'work_duplicate_rejected', 'duplicate', suggestion.id, actorId, {
        consequence,
      }),
    )
    return { suggestion, audit: this.audits.at(-1) ?? null }
  }

  applyBulk(input: Record<string, unknown>, actorId: string) {
    const consequence = confirm(input.confirmation)
    const entityType = text(input.entityType, 40)
    const action = oneOf(input.action, BULK_ACTIONS)
    if (!entityType || !action) throw new WorkError('VALIDATION_FAILED', 'action')
    const ids = bulkIds(this.state, input.scope, entityType)
    const results: Array<{ id: string; status: 'updated' | 'failed'; code: string | null }> = []
    for (const id of ids) {
      try {
        this.applyOne(entityType, action, id, input.payload, actorId)
        results.push({ id, status: 'updated', code: null })
      } catch (error) {
        const code = error instanceof WorkError ? error.code : 'FAILED'
        results.push({ id, status: 'failed', code })
      }
    }
    this.audits.push(
      audit(this.ctx, 'work_bulk_applied', entityType, ids[0] ?? 'none', actorId, {
        action,
        updated: results.filter((item) => item.status === 'updated').length,
        failed: results.filter((item) => item.status === 'failed').length,
        consequence,
      }),
    )
    return { results, audit: this.audits.at(-1) ?? null }
  }

  private applyOne(
    entityType: string,
    action: BulkAction,
    id: string,
    payload: unknown,
    actorId: string,
  ) {
    if (entityType === 'task') {
      const task = this.requireTask(id)
      const body =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      if (action === 'complete') task.status = 'completed'
      else if (action === 'delete') {
        this.state.tasks = this.state.tasks.filter((item) => item.id !== id)
        this.state.links = this.state.links.filter(
          (link) => !(link.fromType === 'task' && link.fromId === id),
        )
      } else if (action === 'set_owner') task.ownerId = stable(body.ownerId, 'ownerId')
      else if (action === 'set_due') task.dueAt = isoOrNull(body.dueAt)
      else if (action === 'set_type') {
        const type = oneOf(body.type, TASK_TYPES)
        if (!type) throw new WorkError('VALIDATION_FAILED', 'type')
        task.type = type
      } else throw new WorkError('VALIDATION_FAILED', 'action')
      if (action !== 'delete') {
        task.version += 1
        task.updatedAt = this.ctx.now
      }
      return
    }
    const record = this.state.records.find(
      (item) => item.id === id && item.entityType === entityType,
    )
    if (!record) throw new WorkError('RECORD_NOT_FOUND', 'id')
    const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    if (action === 'set_stage') {
      if (record.entityType !== 'deal') throw new WorkError('VALIDATION_FAILED', 'action')
      const stage = text(body.stageId ?? body.stage, 80)
      if (!stage) throw new WorkError('VALIDATION_FAILED', 'stage')
      record.stage = stage
    } else if (action === 'set_tags') {
      if (!Array.isArray(body.tags)) throw new WorkError('VALIDATION_FAILED', 'tags')
      record.tags = body.tags.map((tag) => {
        const label = text(tag, 40)
        if (!label) throw new WorkError('VALIDATION_FAILED', 'tags')
        return label
      })
    } else if (action === 'set_field') {
      const field = text(body.field, 40)
      const value = text(body.value, 500)
      const allowed = new Set(['name', 'email', 'phone', 'domain', 'title', 'sku', 'price'])
      if (!field || !allowed.has(field) || value == null)
        throw new WorkError('VALIDATION_FAILED', 'field')
      record.fields = { ...record.fields, [field]: value }
      if (field === 'email') record.email = value.toLowerCase()
      if (field === 'domain') record.domain = value.toLowerCase()
      if (field === 'sku') record.sku = value.toLowerCase()
    } else throw new WorkError('VALIDATION_FAILED', 'action')
    record.version += 1
    record.updatedAt = this.ctx.now
    this.audits.push(
      audit(this.ctx, 'work_record_updated', record.entityType, record.id, actorId, { action }),
    )
  }

  private requireTask(id: string) {
    const task = this.state.tasks.find((item) => item.id === id)
    if (!task) throw new WorkError('NOT_FOUND', 'taskId')
    return task
  }

  private importEntity(
    entityType: RecordType,
    row: Record<string, string>,
    rowNumber: number,
    accept: () => void,
    reject: (row: number, field: string | null, code: string) => void,
  ) {
    const error = validateEntity(entityType, row)
    if (error) {
      reject(rowNumber, error.field, error.code)
      return
    }
    const match = findDeterministic(this.matchPool(), entityType, row)
    if (match.kind === 'ambiguous') {
      reject(rowNumber, match.field, 'AMBIGUOUS_MATCH')
      return
    }
    if (match.kind === 'one') {
      this.openSuggestion(entityType, match.record.id, row, match.field)
      reject(rowNumber, match.field, 'DUPLICATE')
      return
    }
    const record = this.insertRecord(entityType, row)
    if (entityType !== 'catalog') this.imported.push(record)
    accept()
  }

  private importCatalog(
    row: Record<string, string>,
    rowNumber: number,
    accept: () => void,
    reject: (row: number, field: string | null, code: string) => void,
  ) {
    this.importEntity('catalog', row, rowNumber, accept, reject)
  }

  private importCombined(
    row: Record<string, string>,
    rowNumber: number,
    accept: () => void,
    reject: (row: number, field: string | null, code: string) => void,
  ) {
    const contactError = validateEntity('contact', row)
    const title = text(row.title, 200)
    if (contactError) {
      reject(rowNumber, contactError.field, contactError.code)
      return
    }
    if (!title) {
      reject(rowNumber, 'title', 'TITLE_REQUIRED')
      return
    }
    const contactMatch = findDeterministic(this.matchPool(), 'contact', row)
    if (contactMatch.kind === 'ambiguous') {
      reject(rowNumber, contactMatch.field, 'AMBIGUOUS_MATCH')
      return
    }
    const dealMatch = row.externalId
      ? findDeterministic(
          this.matchPool().filter((record) => record.entityType === 'deal'),
          'deal',
          row,
        )
      : { kind: 'none' as const }
    if (dealMatch.kind === 'one') {
      reject(rowNumber, 'externalId', 'DUPLICATE')
      return
    }
    const contact =
      contactMatch.kind === 'one' ? contactMatch.record : this.insertRecord('contact', row)
    if (contactMatch.kind !== 'one') this.imported.push(contact)
    const deal = this.insertRecord('deal', { ...row, title })
    this.imported.push(deal)
    this.state.links.push({
      fromType: 'record',
      fromId: deal.id,
      toType: 'contact',
      toId: contact.id,
    })
    accept()
  }

  private insertRecord(entityType: RecordType, row: Record<string, string>) {
    const email = row.email?.trim().toLowerCase() || null
    const domain =
      row.domain
        ?.trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '') || null
    const sku = row.sku?.trim().toLowerCase() || null
    const fields: Record<string, string> = {}
    for (const [key, value] of Object.entries(row)) if (value.trim()) fields[key] = value.trim()
    if (entityType === 'catalog' && row.price && row.currency && /^[A-Z]{3}$/.test(row.currency)) {
      const minor = minorUnits(row.price)
      if (minor != null) fields.amountMinor = String(minor)
    }
    const record: WorkRecord = {
      id: this.ctx.id(),
      entityType,
      externalId: row.externalId?.trim() || null,
      email,
      domain,
      sku,
      fields,
      tags: [],
      stage: row.stage?.trim() || null,
      version: 1,
      createdAt: this.ctx.now,
      updatedAt: this.ctx.now,
    }
    this.state.records.push(record)
    return record
  }

  private openSuggestion(
    entityType: RecordType,
    survivorId: string,
    row: Record<string, string>,
    field: string,
  ) {
    const duplicate = this.insertRecord(entityType, row)
    const policy = `exact ${field}`
    this.state.duplicates.push({
      id: this.ctx.id(),
      entityType,
      survivorId,
      duplicateId: duplicate.id,
      fields: [field],
      deterministic: true,
      policy,
      status: 'open',
      createdAt: this.ctx.now,
    })
  }

  private matchPool() {
    const hidden = new Set(
      this.state.duplicates
        .filter((item) => item.status === 'open')
        .map((item) => item.duplicateId),
    )
    return this.state.records.filter((record) => !hidden.has(record.id))
  }
}

export type ImportInput = {
  format: string
  fileName: string
  entityType: RecordType
  mode: 'entity' | 'contact_and_deal'
  rows: Array<Record<string, string>>
  actorId: string
  nativeProjection?: boolean
}

export type SearchHit = {
  id: string
  type: string
  title: string
  subtitle: string | null
  href: string
}

function publicLinks(links: WorkLink[]) {
  return links.map((link) => ({ entityType: link.toType, entityId: link.toId }))
}

function recordText(record: WorkRecord) {
  return [
    record.email,
    record.domain,
    record.sku,
    record.externalId,
    record.stage,
    ...Object.values(record.fields),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function validateEntity(entityType: RecordType, row: Record<string, string>) {
  if (entityType === 'contact' && !text(row.email, 200) && !text(row.name, 200))
    return { field: 'name', code: 'NAME_OR_EMAIL_REQUIRED' }
  if (entityType === 'contact' && row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email))
    return { field: 'email', code: 'EMAIL_INVALID' }
  if (entityType === 'company' && !text(row.name, 200) && !text(row.domain, 200))
    return { field: 'name', code: 'NAME_OR_DOMAIN_REQUIRED' }
  if (entityType === 'deal' && !text(row.title, 200))
    return { field: 'title', code: 'TITLE_REQUIRED' }
  if (entityType === 'catalog' && !text(row.sku, 80) && !text(row.name, 200))
    return { field: 'sku', code: 'SKU_OR_NAME_REQUIRED' }
  if (row.amount && !/^-?\d+([.,]\d+)?$/.test(row.amount.trim()))
    return { field: 'amount', code: 'AMOUNT_INVALID' }
  return null
}

function findDeterministic(
  records: readonly WorkRecord[],
  entityType: RecordType,
  row: Record<string, string>,
):
  | { kind: 'none' }
  | { kind: 'one'; record: WorkRecord; field: string }
  | { kind: 'ambiguous'; field: string } {
  const email = row.email?.trim().toLowerCase() ?? ''
  const domain =
    row.domain
      ?.trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '') ?? ''
  const sku = row.sku?.trim().toLowerCase() ?? ''
  const externalId = row.externalId?.trim() ?? ''
  const hits = new Map<string, { record: WorkRecord; field: string }>()
  for (const record of records) {
    if (record.entityType !== entityType) continue
    if (email && record.email === email) hits.set(record.id, { record, field: 'email' })
    else if (domain && record.domain === domain) hits.set(record.id, { record, field: 'domain' })
    else if (sku && record.sku === sku) hits.set(record.id, { record, field: 'sku' })
    else if (externalId && record.externalId === externalId)
      hits.set(record.id, { record, field: 'externalId' })
  }
  const found = [...hits.values()]
  const first = found[0]
  if (!first) return { kind: 'none' }
  if (found.length > 1) return { kind: 'ambiguous', field: first.field }
  return { kind: 'one', record: first.record, field: first.field }
}

function minorUnits(value: string) {
  const normalised = value.trim().replace(',', '.')
  if (!/^-?\d+(\.\d{1,2})?$/.test(normalised)) return null
  const [whole, frac = ''] = normalised.split('.')
  const sign = whole?.startsWith('-') ? -1 : 1
  const digits = `${(whole ?? '').replace('-', '')}${frac.padEnd(2, '0')}`
  const parsed = Number(digits)
  if (!Number.isSafeInteger(parsed)) return null
  return sign * parsed
}

function bulkIds(state: WorkState, scope: unknown, entityType: string) {
  if (!scope || typeof scope !== 'object') throw new WorkError('VALIDATION_FAILED', 'scope')
  const mode = (scope as { mode?: unknown }).mode
  if (mode === 'ids') {
    const ids = (scope as { ids?: unknown }).ids
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200)
      throw new WorkError('VALIDATION_FAILED', 'scope')
    return [...new Set(ids.map((id) => stable(id, 'scope')))]
  }
  if (mode === 'filter') {
    const filter = (scope as { filter?: unknown }).filter
    if (!filter || typeof filter !== 'object' || Array.isArray(filter))
      throw new WorkError('VALIDATION_FAILED', 'scope')
    const query = filter as TaskQuery
    if (entityType === 'task') return filterTasks(state, query).map((task) => task.id)
    const needle =
      typeof (filter as { q?: unknown }).q === 'string'
        ? (filter as { q: string }).q.toLowerCase()
        : ''
    return state.records
      .filter(
        (record) =>
          record.entityType === entityType && (!needle || recordText(record).includes(needle)),
      )
      .map((record) => record.id)
  }
  throw new WorkError('VALIDATION_FAILED', 'scope')
}

function omitBase64<T extends { contentBase64: string }>(row: T): Omit<T, 'contentBase64'> {
  const { contentBase64, ...meta } = row
  void contentBase64
  return meta
}

function cloneState(state: WorkState): WorkState {
  return JSON.parse(JSON.stringify(state)) as WorkState
}
