import {
  sameCrmRef,
  type CrmEngagement,
  type CrmNote,
  type CrmPage,
  type CrmRecordRef,
  type CrmSaveResult,
  type CrmTask,
  type CrmTaskQuery,
  type CrmWorkAuditEvent,
  type CrmWorkObjectType,
  type CrmWorkStore,
} from '@aera/domain'
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm'
import { crmEngagements, crmNotes, crmTasks } from './crm-work-schema'
import type { AeraDatabase } from './store'

type CursorValue = string | number | null

export function encodeCrmCursor(values: readonly CursorValue[]): string {
  return Buffer.from(JSON.stringify(values), 'utf8').toString('base64url')
}

/** Undefined for anything that is not a cursor this module issued. */
export function decodeCrmCursor(cursor: string, length: number): CursorValue[] | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!Array.isArray(value) || value.length !== length) return undefined
    if (!value.every((item) => item === null || ['string', 'number'].includes(typeof item)))
      return undefined
    return value as CursorValue[]
  } catch {
    return undefined
  }
}

export type AeraTransaction = Parameters<Parameters<AeraDatabase['transaction']>[0]>[0]

/**
 * Appends history events to the shared CRM audit trail inside the caller's transaction. The
 * CRM records model owns that table; this store only hands it the events.
 */
export type CrmAuditTxWriter = (
  tx: AeraTransaction,
  events: readonly CrmWorkAuditEvent[],
) => Promise<void>

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

type TaskRow = typeof crmTasks.$inferSelect
type NoteRow = typeof crmNotes.$inferSelect
type EngagementRow = typeof crmEngagements.$inferSelect

const refs = (value: { objectType: string; objectId: string }[]) => value as CrmRecordRef[]

function taskFromRow(row: TaskRow): CrmTask {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    description: row.description,
    type: row.type as CrmTask['type'],
    status: row.status as CrmTask['status'],
    priority: row.priority as CrmTask['priority'],
    dueAt: isoOrNull(row.dueAt),
    remindAt: isoOrNull(row.remindAt),
    ownerId: row.ownerId,
    related: refs(row.related),
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    completedAt: isoOrNull(row.completedAt),
    version: row.version,
    deletedAt: isoOrNull(row.deletedAt),
  }
}

function noteFromRow(row: NoteRow): CrmNote {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    body: row.body,
    related: refs(row.related),
    pinned: row.pinned,
    authorId: row.authorId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    version: row.version,
    deletedAt: isoOrNull(row.deletedAt),
  }
}

function engagementFromRow(row: EngagementRow): CrmEngagement {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind as CrmEngagement['kind'],
    related: refs(row.related),
    occurredAt: iso(row.occurredAt),
    direction: row.direction as CrmEngagement['direction'],
    outcome: row.outcome,
    durationSec: row.durationSec,
    subject: row.subject,
    body: row.body,
    authorId: row.authorId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    version: row.version,
    deletedAt: isoOrNull(row.deletedAt),
  }
}

/** Cursor of the last item of a page, in the sort order of `query`. */
function taskCursor(task: CrmTask, sort: CrmTaskQuery['sort']): string {
  if (sort === 'due') return encodeCrmCursor([task.dueAt, task.id])
  if (sort === 'created') return encodeCrmCursor([task.createdAt, task.id])
  return encodeCrmCursor([task.updatedAt, task.id])
}

/** Invalid cursors are rejected by the API before they reach the store. */
function cursorValues(query: CrmTaskQuery): [string | null, string] | null {
  if (!query.cursor) return null
  const values = decodeCrmCursor(query.cursor, 2)
  if (!values || typeof values[1] !== 'string') return null
  const first = values[0]
  return [typeof first === 'string' ? first : null, values[1]]
}

const ms = (value: string) => new Date(value).getTime()

/** Due ascending with undated tasks last, then id; created/updated newest first, then id. */
function compareTasks(sort: CrmTaskQuery['sort']) {
  return (a: CrmTask, b: CrmTask): number => {
    if (sort === 'due') {
      if (a.dueAt !== b.dueAt) {
        if (a.dueAt === null) return 1
        if (b.dueAt === null) return -1
        return ms(a.dueAt) - ms(b.dueAt)
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    }
    const key = sort === 'created' ? 'createdAt' : 'updatedAt'
    if (a[key] !== b[key]) return ms(b[key]) - ms(a[key])
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  }
}

function afterCursor(task: CrmTask, sort: CrmTaskQuery['sort'], cursor: [string | null, string]) {
  const [value, id] = cursor
  if (sort === 'due') {
    if (value === null) return task.dueAt === null && task.id > id
    if (task.dueAt === null) return true
    return ms(task.dueAt) > ms(value) || (ms(task.dueAt) === ms(value) && task.id > id)
  }
  const own = sort === 'created' ? task.createdAt : task.updatedAt
  return value !== null && (ms(own) < ms(value) || (ms(own) === ms(value) && task.id < id))
}

function matchesTask(task: CrmTask, query: CrmTaskQuery): boolean {
  if (query.deleted === 'only' ? task.deletedAt === null : task.deletedAt !== null) return false
  if (query.status && task.status !== query.status) return false
  if (query.ownerId && task.ownerId !== query.ownerId) return false
  const related = query.related
  if (related && !task.related.some((ref) => sameCrmRef(ref, related))) return false
  if (query.text && !task.title.toLowerCase().includes(query.text.toLowerCase())) return false
  if (query.withoutDue && task.dueAt !== null) return false
  if (query.dueBefore && (task.dueAt === null || ms(task.dueAt) >= ms(query.dueBefore)))
    return false
  if (query.dueFrom && (task.dueAt === null || ms(task.dueAt) < ms(query.dueFrom))) return false
  return true
}

function page<T>(items: T[], limit: number, cursorOf: (item: T) => string): CrmPage<T> {
  const more = items.length > limit
  const slice = more ? items.slice(0, limit) : items
  const last = slice.at(-1)
  return { items: slice, nextCursor: more && last ? cursorOf(last) : null }
}

/** Escapes LIKE wildcards so a search for `50%` means the text `50%`. */
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`

const containsRef = (column: SQLWrapper, ref: CrmRecordRef) =>
  sql`${column} @> ${JSON.stringify([{ objectType: ref.objectType, objectId: ref.objectId }])}::jsonb`

export class DrizzleCrmWorkStore implements CrmWorkStore {
  constructor(
    private readonly db: AeraDatabase,
    private readonly writeAudit: CrmAuditTxWriter,
  ) {}

  async insertTask(task: CrmTask, events: readonly CrmWorkAuditEvent[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(crmTasks).values(task)
      await this.writeAudit(tx, events)
    })
  }

  async getTask(workspaceId: string, taskId: string): Promise<CrmTask | undefined> {
    const [row] = await this.db
      .select()
      .from(crmTasks)
      .where(and(eq(crmTasks.workspaceId, workspaceId), eq(crmTasks.id, taskId)))
    return row ? taskFromRow(row) : undefined
  }

  async updateTask(
    task: CrmTask,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmTask>> {
    return this.db.transaction(async (tx) => {
      const { id, workspaceId, createdAt: _createdAt, createdBy: _createdBy, ...changes } = task
      const [row] = await tx
        .update(crmTasks)
        .set(changes)
        .where(
          and(
            eq(crmTasks.workspaceId, workspaceId),
            eq(crmTasks.id, id),
            eq(crmTasks.version, expectedVersion),
          ),
        )
        .returning()
      if (row) {
        await this.writeAudit(tx, events)
        return { kind: 'ok', value: taskFromRow(row) }
      }
      const [current] = await tx
        .select()
        .from(crmTasks)
        .where(and(eq(crmTasks.workspaceId, workspaceId), eq(crmTasks.id, id)))
      return current ? { kind: 'conflict', current: taskFromRow(current) } : { kind: 'missing' }
    })
  }

  async listTasks(workspaceId: string, query: CrmTaskQuery): Promise<CrmPage<CrmTask>> {
    const where: (SQL | undefined)[] = [
      eq(crmTasks.workspaceId, workspaceId),
      query.deleted === 'only' ? isNotNull(crmTasks.deletedAt) : isNull(crmTasks.deletedAt),
    ]
    if (query.status) where.push(eq(crmTasks.status, query.status))
    if (query.ownerId) where.push(eq(crmTasks.ownerId, query.ownerId))
    if (query.related) where.push(containsRef(crmTasks.related, query.related))
    if (query.text) where.push(ilike(crmTasks.title, likePattern(query.text)))
    if (query.withoutDue) where.push(isNull(crmTasks.dueAt))
    if (query.dueBefore) where.push(lt(crmTasks.dueAt, query.dueBefore))
    if (query.dueFrom) where.push(gte(crmTasks.dueAt, query.dueFrom))
    const cursor = cursorValues(query)
    if (cursor) {
      const [value, id] = cursor
      if (query.sort === 'due')
        where.push(
          value === null
            ? and(isNull(crmTasks.dueAt), gt(crmTasks.id, id))
            : or(
                gt(crmTasks.dueAt, value),
                and(eq(crmTasks.dueAt, value), gt(crmTasks.id, id)),
                isNull(crmTasks.dueAt),
              ),
        )
      else {
        const column = query.sort === 'created' ? crmTasks.createdAt : crmTasks.updatedAt
        where.push(
          value === null
            ? sql`false`
            : or(lt(column, value), and(eq(column, value), lt(crmTasks.id, id))),
        )
      }
    }
    const order =
      query.sort === 'due'
        ? [sql`${crmTasks.dueAt} asc nulls last`, asc(crmTasks.id)]
        : query.sort === 'created'
          ? [desc(crmTasks.createdAt), desc(crmTasks.id)]
          : [desc(crmTasks.updatedAt), desc(crmTasks.id)]
    const rows = await this.db
      .select()
      .from(crmTasks)
      .where(and(...where))
      .orderBy(...order)
      .limit(query.limit + 1)
    return page(rows.map(taskFromRow), query.limit, (task) => taskCursor(task, query.sort))
  }

  async listOpenTasks(workspaceId: string, ownerId?: string): Promise<CrmTask[]> {
    const rows = await this.db
      .select()
      .from(crmTasks)
      .where(
        and(
          eq(crmTasks.workspaceId, workspaceId),
          eq(crmTasks.status, 'open'),
          isNull(crmTasks.deletedAt),
          ownerId ? eq(crmTasks.ownerId, ownerId) : undefined,
        ),
      )
    return rows.map(taskFromRow)
  }

  async insertNote(note: CrmNote, events: readonly CrmWorkAuditEvent[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(crmNotes).values(note)
      await this.writeAudit(tx, events)
    })
  }

  async getNote(workspaceId: string, noteId: string): Promise<CrmNote | undefined> {
    const [row] = await this.db
      .select()
      .from(crmNotes)
      .where(and(eq(crmNotes.workspaceId, workspaceId), eq(crmNotes.id, noteId)))
    return row ? noteFromRow(row) : undefined
  }

  async updateNote(
    note: CrmNote,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmNote>> {
    return this.db.transaction(async (tx) => {
      const { id, workspaceId, createdAt: _createdAt, authorId: _authorId, ...changes } = note
      const [row] = await tx
        .update(crmNotes)
        .set(changes)
        .where(
          and(
            eq(crmNotes.workspaceId, workspaceId),
            eq(crmNotes.id, id),
            eq(crmNotes.version, expectedVersion),
          ),
        )
        .returning()
      if (row) {
        await this.writeAudit(tx, events)
        return { kind: 'ok', value: noteFromRow(row) }
      }
      const [current] = await tx
        .select()
        .from(crmNotes)
        .where(and(eq(crmNotes.workspaceId, workspaceId), eq(crmNotes.id, id)))
      return current ? { kind: 'conflict', current: noteFromRow(current) } : { kind: 'missing' }
    })
  }

  async listNotes(workspaceId: string, related: CrmRecordRef, limit: number): Promise<CrmNote[]> {
    const rows = await this.db
      .select()
      .from(crmNotes)
      .where(
        and(
          eq(crmNotes.workspaceId, workspaceId),
          isNull(crmNotes.deletedAt),
          containsRef(crmNotes.related, related),
        ),
      )
      .orderBy(desc(crmNotes.pinned), desc(crmNotes.createdAt), desc(crmNotes.id))
      .limit(limit)
    return rows.map(noteFromRow)
  }

  async insertEngagement(
    engagement: CrmEngagement,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(crmEngagements).values(engagement)
      await this.writeAudit(tx, events)
    })
  }

  async getEngagement(
    workspaceId: string,
    engagementId: string,
  ): Promise<CrmEngagement | undefined> {
    const [row] = await this.db
      .select()
      .from(crmEngagements)
      .where(and(eq(crmEngagements.workspaceId, workspaceId), eq(crmEngagements.id, engagementId)))
    return row ? engagementFromRow(row) : undefined
  }

  async updateEngagement(
    engagement: CrmEngagement,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmEngagement>> {
    return this.db.transaction(async (tx) => {
      const { id, workspaceId, createdAt: _createdAt, authorId: _authorId, ...changes } = engagement
      const [row] = await tx
        .update(crmEngagements)
        .set(changes)
        .where(
          and(
            eq(crmEngagements.workspaceId, workspaceId),
            eq(crmEngagements.id, id),
            eq(crmEngagements.version, expectedVersion),
          ),
        )
        .returning()
      if (row) {
        await this.writeAudit(tx, events)
        return { kind: 'ok', value: engagementFromRow(row) }
      }
      const [current] = await tx
        .select()
        .from(crmEngagements)
        .where(and(eq(crmEngagements.workspaceId, workspaceId), eq(crmEngagements.id, id)))
      return current
        ? { kind: 'conflict', current: engagementFromRow(current) }
        : { kind: 'missing' }
    })
  }

  async listLinkedWork(
    workspaceId: string,
    related: CrmRecordRef,
  ): Promise<{ objectType: CrmWorkObjectType; objectId: string }[]> {
    const [tasks, notes, engagements] = await Promise.all([
      this.db
        .select({ id: crmTasks.id })
        .from(crmTasks)
        .where(and(eq(crmTasks.workspaceId, workspaceId), containsRef(crmTasks.related, related))),
      this.db
        .select({ id: crmNotes.id })
        .from(crmNotes)
        .where(and(eq(crmNotes.workspaceId, workspaceId), containsRef(crmNotes.related, related))),
      this.db
        .select({ id: crmEngagements.id })
        .from(crmEngagements)
        .where(
          and(
            eq(crmEngagements.workspaceId, workspaceId),
            containsRef(crmEngagements.related, related),
          ),
        ),
    ])
    return [
      ...tasks.map((row) => ({ objectType: 'task' as const, objectId: row.id })),
      ...notes.map((row) => ({ objectType: 'note' as const, objectId: row.id })),
      ...engagements.map((row) => ({ objectType: 'engagement' as const, objectId: row.id })),
    ]
  }
}

/** Demo and tests. History events go to the in-memory CRM audit trail through `appendAudit`. */
export class MemoryCrmWorkStore implements CrmWorkStore {
  private readonly tasks = new Map<string, CrmTask>()
  private readonly notes = new Map<string, CrmNote>()
  private readonly engagements = new Map<string, CrmEngagement>()

  constructor(
    private readonly appendAudit: (events: readonly CrmWorkAuditEvent[]) => Promise<void>,
  ) {}

  private key = (workspaceId: string, id: string) => `${workspaceId}\u0000${id}`

  async insertTask(task: CrmTask, events: readonly CrmWorkAuditEvent[]): Promise<void> {
    const key = this.key(task.workspaceId, task.id)
    if (this.tasks.has(key)) throw new Error('duplicate task id')
    this.tasks.set(key, structuredClone(task))
    await this.appendAudit(events)
  }

  async getTask(workspaceId: string, taskId: string): Promise<CrmTask | undefined> {
    const task = this.tasks.get(this.key(workspaceId, taskId))
    return task ? structuredClone(task) : undefined
  }

  async updateTask(
    task: CrmTask,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmTask>> {
    return this.compareAndSet(this.tasks, task, expectedVersion, events)
  }

  async listTasks(workspaceId: string, query: CrmTaskQuery): Promise<CrmPage<CrmTask>> {
    const cursor = cursorValues(query)
    const items = [...this.tasks.values()]
      .filter((task) => task.workspaceId === workspaceId && matchesTask(task, query))
      .filter((task) => !cursor || afterCursor(task, query.sort, cursor))
      .sort(compareTasks(query.sort))
      .slice(0, query.limit + 1)
      .map((task) => structuredClone(task))
    return page(items, query.limit, (task) => taskCursor(task, query.sort))
  }

  async listOpenTasks(workspaceId: string, ownerId?: string): Promise<CrmTask[]> {
    return [...this.tasks.values()]
      .filter(
        (task) =>
          task.workspaceId === workspaceId &&
          task.status === 'open' &&
          task.deletedAt === null &&
          (!ownerId || task.ownerId === ownerId),
      )
      .map((task) => structuredClone(task))
  }

  async insertNote(note: CrmNote, events: readonly CrmWorkAuditEvent[]): Promise<void> {
    const key = this.key(note.workspaceId, note.id)
    if (this.notes.has(key)) throw new Error('duplicate note id')
    this.notes.set(key, structuredClone(note))
    await this.appendAudit(events)
  }

  async getNote(workspaceId: string, noteId: string): Promise<CrmNote | undefined> {
    const note = this.notes.get(this.key(workspaceId, noteId))
    return note ? structuredClone(note) : undefined
  }

  async updateNote(
    note: CrmNote,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmNote>> {
    return this.compareAndSet(this.notes, note, expectedVersion, events)
  }

  async listNotes(workspaceId: string, related: CrmRecordRef, limit: number): Promise<CrmNote[]> {
    return [...this.notes.values()]
      .filter(
        (note) =>
          note.workspaceId === workspaceId &&
          note.deletedAt === null &&
          note.related.some((ref) => sameCrmRef(ref, related)),
      )
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          ms(b.createdAt) - ms(a.createdAt) ||
          (a.id < b.id ? 1 : -1),
      )
      .slice(0, limit)
      .map((note) => structuredClone(note))
  }

  async insertEngagement(
    engagement: CrmEngagement,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<void> {
    const key = this.key(engagement.workspaceId, engagement.id)
    if (this.engagements.has(key)) throw new Error('duplicate engagement id')
    this.engagements.set(key, structuredClone(engagement))
    await this.appendAudit(events)
  }

  async getEngagement(
    workspaceId: string,
    engagementId: string,
  ): Promise<CrmEngagement | undefined> {
    const engagement = this.engagements.get(this.key(workspaceId, engagementId))
    return engagement ? structuredClone(engagement) : undefined
  }

  async updateEngagement(
    engagement: CrmEngagement,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<CrmEngagement>> {
    return this.compareAndSet(this.engagements, engagement, expectedVersion, events)
  }

  async listLinkedWork(
    workspaceId: string,
    related: CrmRecordRef,
  ): Promise<{ objectType: CrmWorkObjectType; objectId: string }[]> {
    const linked = <T extends { workspaceId: string; related: CrmRecordRef[]; id: string }>(
      items: Iterable<T>,
      objectType: CrmWorkObjectType,
    ) =>
      [...items]
        .filter(
          (item) =>
            item.workspaceId === workspaceId &&
            item.related.some((ref) => sameCrmRef(ref, related)),
        )
        .map((item) => ({ objectType, objectId: item.id }))
    return [
      ...linked(this.tasks.values(), 'task'),
      ...linked(this.notes.values(), 'note'),
      ...linked(this.engagements.values(), 'engagement'),
    ]
  }

  private async compareAndSet<T extends { workspaceId: string; id: string; version: number }>(
    items: Map<string, T>,
    next: T,
    expectedVersion: number,
    events: readonly CrmWorkAuditEvent[],
  ): Promise<CrmSaveResult<T>> {
    const key = this.key(next.workspaceId, next.id)
    const current = items.get(key)
    if (!current) return { kind: 'missing' }
    if (current.version !== expectedVersion)
      return { kind: 'conflict', current: structuredClone(current) }
    items.set(key, structuredClone(next))
    await this.appendAudit(events)
    return { kind: 'ok', value: structuredClone(next) }
  }
}
