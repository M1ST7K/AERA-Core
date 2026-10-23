/**
 * Daily CRM work around records: tasks, notes and the activity timeline (Major 4).
 * Records themselves (contact, company, deal) belong to the CRM records model; this module only
 * points at them through `CrmRecordRef`, so it never reads or writes their tables.
 */

export const CRM_OBJECT_TYPES = ['contact', 'company', 'deal'] as const
export type CrmObjectType = (typeof CRM_OBJECT_TYPES)[number]

export type CrmRecordRef = { objectType: CrmObjectType; objectId: string }

export function isCrmObjectType(value: unknown): value is CrmObjectType {
  return typeof value === 'string' && (CRM_OBJECT_TYPES as readonly string[]).includes(value)
}

export const CRM_TASK_TYPES = ['todo', 'call', 'email', 'meeting', 'follow_up'] as const
export type CrmTaskType = (typeof CRM_TASK_TYPES)[number]

export const CRM_TASK_STATUSES = ['open', 'done', 'cancelled'] as const
export type CrmTaskStatus = (typeof CRM_TASK_STATUSES)[number]

export const CRM_TASK_PRIORITIES = ['normal', 'high'] as const
export type CrmTaskPriority = (typeof CRM_TASK_PRIORITIES)[number]

export type CrmTask = {
  id: string
  workspaceId: string
  title: string
  description: string | null
  type: CrmTaskType
  status: CrmTaskStatus
  priority: CrmTaskPriority
  dueAt: string | null
  remindAt: string | null
  ownerId: string
  related: CrmRecordRef[]
  createdBy: string
  createdAt: string
  updatedAt: string
  completedAt: string | null
  /** Starts at 1; every write bumps it, a write with a stale version is a conflict. */
  version: number
  deletedAt: string | null
}

export type CrmNote = {
  id: string
  workspaceId: string
  body: string
  related: CrmRecordRef[]
  pinned: boolean
  authorId: string
  createdAt: string
  updatedAt: string
  version: number
  deletedAt: string | null
}

export const CRM_ENGAGEMENT_KINDS = ['call', 'meeting', 'email'] as const
export type CrmEngagementKind = (typeof CRM_ENGAGEMENT_KINDS)[number]

/** A call, meeting or email logged by hand. An object, so a mistake in the log can be fixed. */
export type CrmEngagement = {
  id: string
  workspaceId: string
  kind: CrmEngagementKind
  related: CrmRecordRef[]
  occurredAt: string
  direction: 'inbound' | 'outbound' | null
  outcome: string | null
  durationSec: number | null
  subject: string | null
  body: string | null
  authorId: string
  createdAt: string
  updatedAt: string
  version: number
  deletedAt: string | null
}

/** Who caused a change. AI and automation never act silently: their changes carry their origin. */
export const CRM_ORIGINS = ['user', 'workflow', 'integration', 'system', 'ai'] as const
export type CrmOrigin = (typeof CRM_ORIGINS)[number]

export type CrmWorkObjectType = 'task' | 'note' | 'engagement'

export const CRM_WORK_ACTIONS = [
  'created',
  'updated',
  'completed',
  'reopened',
  'deleted',
  'restored',
] as const
export type CrmWorkAction = (typeof CRM_WORK_ACTIONS)[number]

type Snapshot = Record<string, unknown>

/**
 * One append-only history entry of the shared CRM audit trail, as tasks, notes and engagements
 * write it. Before/after are field snapshots; they never hold secrets.
 */
export type CrmWorkAuditEvent = {
  id: string
  workspaceId: string
  at: string
  actorId: string | null
  origin: CrmOrigin
  correlationId: string | null
  action: CrmWorkAction
  objectType: CrmWorkObjectType
  objectId: string
  before: Snapshot | null
  after: Snapshot | null
}

export const CRM_LIMITS = {
  taskTitle: 300,
  taskDescription: 5_000,
  noteBody: 10_000,
  related: 5,
  engagementBody: 5_000,
  engagementSubject: 300,
  outcome: 120,
  pageSize: 100,
} as const

export type CrmPage<T> = { items: T[]; nextCursor: string | null }

export type CrmDueBucket = 'overdue' | 'today' | 'week' | 'later' | 'none'

/** Calendar day of `iso` in `timeZone` as YYYY-MM-DD. */
function localDay(iso: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(typeof iso === 'string' ? new Date(iso) : iso)
}

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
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

/** The UTC instant at which the workspace's calendar day `addDays` after today begins. */
export function crmLocalDayStart(now: Date, timeZone: string, addDays: number): string {
  const midnight = Date.parse(`${shiftDay(localDay(now, timeZone), addDays)}T00:00:00.000Z`)
  // Two passes settle the offset across a daylight-saving change.
  const first = midnight - zoneOffset(midnight, timeZone)
  return new Date(midnight - zoneOffset(first, timeZone)).toISOString()
}

/**
 * Where an open task sits in the work queue, by the workspace's calendar: past due, due today,
 * due in the next seven days, later, or without a due date. Closed tasks have no bucket.
 */
export function crmDueBucket(
  task: Pick<CrmTask, 'dueAt' | 'status'>,
  now: Date,
  timeZone: string,
): CrmDueBucket | null {
  if (task.status !== 'open') return null
  if (!task.dueAt) return 'none'
  if (new Date(task.dueAt).getTime() < now.getTime()) return 'overdue'
  const today = localDay(now, timeZone)
  const due = localDay(task.dueAt, timeZone)
  if (due <= today) return 'today'
  if (due <= shiftDay(today, 7)) return 'week'
  return 'later'
}

export function sameCrmRef(a: CrmRecordRef, b: CrmRecordRef): boolean {
  return a.objectType === b.objectType && a.objectId === b.objectId
}

/** Drops repeated refs, keeping the first occurrence. */
export function uniqueCrmRefs(refs: readonly CrmRecordRef[]): CrmRecordRef[] {
  const out: CrmRecordRef[] = []
  for (const ref of refs) if (!out.some((item) => sameCrmRef(item, ref))) out.push(ref)
  return out
}

export type CrmTaskQuery = {
  status?: CrmTaskStatus
  ownerId?: string
  related?: CrmRecordRef
  /** Case-insensitive substring of the title. */
  text?: string
  /** Open tasks due before this instant (overdue / today / week windows are built from it). */
  dueBefore?: string
  /** Open tasks due at or after this instant. */
  dueFrom?: string
  withoutDue?: boolean
  /** Deleted tasks are hidden unless asked for: `only` lists the bin. */
  deleted?: 'exclude' | 'only'
  sort: 'due' | 'created' | 'updated'
  cursor: string | null
  limit: number
}

export type CrmSaveResult<T> =
  { kind: 'ok'; value: T } | { kind: 'conflict'; current: T } | { kind: 'missing' }

/**
 * Persistence of tasks, notes and engagements. Every method is scoped to one workspace, and every
 * write appends its history events to the shared CRM audit trail in the same transaction.
 */
export interface CrmWorkStore {
  insertTask(task: CrmTask, events: readonly CrmWorkAuditEvent[]): Promise<void>
  getTask(workspaceId: string, taskId: string): Promise<CrmTask | undefined>
  /** Compare-and-set on `version`: the stored task must still have `expectedVersion`. */
  updateTask(
    task: CrmTask,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmTask>>
  listTasks(workspaceId: string, query: CrmTaskQuery): Promise<CrmPage<CrmTask>>
  /** Open, not deleted tasks (work-queue counters), optionally of one owner. */
  listOpenTasks(workspaceId: string, ownerId?: string): Promise<CrmTask[]>

  insertNote(note: CrmNote, events: readonly CrmWorkAuditEvent[]): Promise<void>
  getNote(workspaceId: string, noteId: string): Promise<CrmNote | undefined>
  updateNote(
    note: CrmNote,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmNote>>
  /** Not deleted notes of one record: pinned first, then newest first. */
  listNotes(workspaceId: string, related: CrmRecordRef, limit: number): Promise<CrmNote[]>

  insertEngagement(engagement: CrmEngagement, events: readonly CrmWorkAuditEvent[]): Promise<void>
  getEngagement(workspaceId: string, engagementId: string): Promise<CrmEngagement | undefined>
  updateEngagement(
    engagement: CrmEngagement,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmEngagement>>

  /**
   * Ids of every task, note and engagement ever linked to the record, deleted ones included,
   * so its timeline keeps their history.
   */
  listLinkedWork(
    workspaceId: string,
    related: CrmRecordRef,
  ): Promise<{ objectType: CrmWorkObjectType; objectId: string }[]>
}

/** What the CRM records model tells this module about records it points at. */
export type CrmRecordSummary = CrmRecordRef & {
  title: string
  ownerId: string | null
}

/**
 * Implemented by the CRM records model. Tasks and notes may only point at records that exist in
 * the same workspace and are not deleted.
 */
export interface CrmRecordDirectory {
  resolve(workspaceId: string, refs: readonly CrmRecordRef[]): Promise<CrmRecordSummary[]>
}
