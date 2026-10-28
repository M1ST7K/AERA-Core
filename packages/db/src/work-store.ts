import { randomUUID } from 'node:crypto'
import {
  commitWork,
  WorkEngine,
  type AuditDraft,
  type RecordType,
  type TaskStatus,
  type TaskType,
  type WorkActivity,
  type WorkAttachment,
  type WorkDuplicate,
  type WorkDuplicateEvent,
  type WorkExport,
  type WorkGateway,
  type WorkImport,
  type WorkLink,
  type WorkNote,
  type WorkOrigin,
  type WorkRecord,
  type WorkState,
  type WorkTask,
  type WorkView,
} from '@aera/domain'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import * as core from './schema'
import * as w from './work-schema'

type Db = PgDatabase<PgQueryResultHKT, typeof core>

const ctx = () => ({ now: new Date().toISOString(), id: () => `wrk_${randomUUID()}` })

export function drizzleWork(db: Db, workspaceId: string): WorkGateway {
  return {
    read: async (fn) => fn(new WorkEngine(await load(db, workspaceId), ctx())),
    commit: (idempotency, fn) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select id from workspaces where id = ${workspaceId} for update`)
        return commitWork(
          () => load(tx, workspaceId),
          (next, audits, previous) => save(tx, workspaceId, previous, next, audits),
          ctx(),
          idempotency,
          fn,
        )
      }),
  }
}

async function load(db: Db, workspaceId: string): Promise<WorkState> {
  const [
    tasks,
    notes,
    activities,
    links,
    records,
    attachments,
    imports,
    exports,
    duplicates,
    events,
    views,
    idem,
  ] = await Promise.all([
    db.select().from(w.workTasks).where(eq(w.workTasks.workspaceId, workspaceId)),
    db.select().from(w.workNotes).where(eq(w.workNotes.workspaceId, workspaceId)),
    db.select().from(w.workActivities).where(eq(w.workActivities.workspaceId, workspaceId)),
    db.select().from(w.workLinks).where(eq(w.workLinks.workspaceId, workspaceId)),
    db.select().from(w.workRecords).where(eq(w.workRecords.workspaceId, workspaceId)),
    db.select().from(w.workAttachments).where(eq(w.workAttachments.workspaceId, workspaceId)),
    db.select().from(w.workImports).where(eq(w.workImports.workspaceId, workspaceId)),
    db.select().from(w.workExports).where(eq(w.workExports.workspaceId, workspaceId)),
    db.select().from(w.workDuplicates).where(eq(w.workDuplicates.workspaceId, workspaceId)),
    db
      .select()
      .from(w.workDuplicateEvents)
      .where(eq(w.workDuplicateEvents.workspaceId, workspaceId)),
    db.select().from(w.workViews).where(eq(w.workViews.workspaceId, workspaceId)),
    db.select().from(w.workIdempotency).where(eq(w.workIdempotency.workspaceId, workspaceId)),
  ])
  return {
    tasks: tasks.map(toTask),
    notes: notes.map(toNote),
    activities: activities.map(toActivity),
    links: links.map(toLink),
    records: records.map(toRecord),
    attachments: attachments.map(toAttachment),
    imports: imports.map(toImport),
    exports: exports.map(toExport),
    duplicates: duplicates.map(toDuplicate),
    duplicateEvents: events.map(toEvent),
    views: views.map(toView),
    idempotency: idem.map((row) => ({
      key: row.key,
      hash: row.hash,
      status: row.status,
      body: row.body,
      createdAt: row.createdAt,
    })),
  }
}

/** One table of the work state: how a row is keyed and stored. */
type Collection<T> = {
  table: { workspaceId: unknown }
  key: (row: T) => string
  /** Deletes one stored row by its key columns. */
  where: (row: T) => SQL
  toRow: (row: T) => Record<string, unknown>
  /** History never changes once written: a commit may only add rows. */
  appendOnly?: boolean
}

const byId = <T extends { id: string }>(
  table: { workspaceId: unknown; id: unknown },
  toRow: (row: T) => Record<string, unknown> = (row) => ({ ...row }),
  appendOnly = false,
): Collection<T> => ({
  table,
  key: (row) => row.id,
  where: (row) => eq(table.id as typeof w.workTasks.id, row.id),
  toRow,
  appendOnly,
})

/**
 * Writes only what the commit changed: new rows are inserted, removed rows deleted and changed
 * rows replaced. Activities and the audit trail are append-only; untouched rows are not written.
 */
async function save(
  db: Db,
  workspaceId: string,
  previous: WorkState,
  state: WorkState,
  audits: AuditDraft[],
) {
  const sync = async <T>(collection: Collection<T>, before: readonly T[], after: readonly T[]) => {
    const old = new Map(before.map((row) => [collection.key(row), row]))
    const next = new Map(after.map((row) => [collection.key(row), row]))
    const removed = [...old.entries()].filter(([key]) => !next.has(key)).map(([, row]) => row)
    const changed = [...next.entries()]
      .filter(([key, row]) => old.has(key) && JSON.stringify(old.get(key)) !== JSON.stringify(row))
      .map(([, row]) => row)
    const added = [...next.entries()].filter(([key]) => !old.has(key)).map(([, row]) => row)
    if (collection.appendOnly && (removed.length || changed.length))
      throw new Error('append-only work history was rewritten')
    const scoped = collection.table as unknown as { workspaceId: typeof w.workTasks.workspaceId }
    for (const row of [...removed, ...changed])
      await db
        .delete(collection.table as never)
        .where(and(eq(scoped.workspaceId, workspaceId), collection.where(row)))
    const rows = [...changed, ...added].map((row) => ({ ...collection.toRow(row), workspaceId }))
    if (rows.length) await db.insert(collection.table as never).values(rows as never)
  }
  await sync(byId<WorkTask>(w.workTasks), previous.tasks, state.tasks)
  await sync(byId<WorkNote>(w.workNotes), previous.notes, state.notes)
  await sync(
    byId<WorkActivity>(w.workActivities, undefined, true),
    previous.activities,
    state.activities,
  )
  await sync<WorkLink>(
    {
      table: w.workLinks,
      key: (link) => `${link.fromType}\u0000${link.fromId}\u0000${link.toType}\u0000${link.toId}`,
      where: (link) =>
        and(
          eq(w.workLinks.fromType, link.fromType),
          eq(w.workLinks.fromId, link.fromId),
          eq(w.workLinks.toType, link.toType),
          eq(w.workLinks.toId, link.toId),
        )!,
      toRow: (link) => ({ ...link }),
    },
    previous.links,
    state.links,
  )
  await sync(byId<WorkRecord>(w.workRecords), previous.records, state.records)
  await sync(byId<WorkAttachment>(w.workAttachments), previous.attachments, state.attachments)
  await sync(byId<WorkImport>(w.workImports), previous.imports, state.imports)
  await sync(byId<WorkExport>(w.workExports), previous.exports, state.exports)
  await sync(byId<WorkDuplicate>(w.workDuplicates), previous.duplicates, state.duplicates)
  await sync(
    byId<WorkDuplicateEvent>(w.workDuplicateEvents, undefined, true),
    previous.duplicateEvents,
    state.duplicateEvents,
  )
  await sync(byId<WorkView>(w.workViews), previous.views, state.views)
  await sync<WorkState['idempotency'][number]>(
    {
      table: w.workIdempotency,
      key: (row) => row.key,
      where: (row) => eq(w.workIdempotency.key, row.key),
      toRow: (row) => ({ ...row }),
      appendOnly: true,
    },
    previous.idempotency,
    state.idempotency,
  )
  if (audits.length) {
    await db.insert(core.auditLog).values(audits.map((entry) => ({ ...entry, workspaceId })))
  }
}

function toTask(row: typeof w.workTasks.$inferSelect): WorkTask {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    type: row.type as TaskType,
    status: row.status as TaskStatus,
    dueAt: row.dueAt,
    reminderMinutes: row.reminderMinutes,
    ownerId: row.ownerId,
    origin: row.origin as WorkOrigin,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
  }
}

function toNote(row: typeof w.workNotes.$inferSelect): WorkNote {
  return {
    id: row.id,
    body: row.body,
    format: row.format === 'rich' ? 'rich' : 'plain',
    authorId: row.authorId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toActivity(row: typeof w.workActivities.$inferSelect): WorkActivity {
  return {
    id: row.id,
    type: row.type,
    recognised: row.recognised,
    occurredAt: row.occurredAt,
    title: row.title,
    summary: row.summary,
    actorId: row.actorId,
    origin: (row.origin as WorkOrigin | null) ?? null,
    correlationId: row.correlationId,
  }
}

function toLink(row: typeof w.workLinks.$inferSelect): WorkLink {
  return { fromType: row.fromType, fromId: row.fromId, toType: row.toType, toId: row.toId }
}

function toRecord(row: typeof w.workRecords.$inferSelect): WorkRecord {
  return {
    id: row.id,
    entityType: row.entityType as RecordType,
    externalId: row.externalId,
    email: row.email,
    domain: row.domain,
    sku: row.sku,
    fields: (row.fields ?? {}) as Record<string, string>,
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    stage: row.stage,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toAttachment(row: typeof w.workAttachments.$inferSelect): WorkAttachment {
  return {
    id: row.id,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    contentBase64: row.contentBase64,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
}

function toImport(row: typeof w.workImports.$inferSelect): WorkImport {
  return {
    id: row.id,
    status: row.status as WorkImport['status'],
    entityType: row.entityType,
    mode: row.mode,
    format: row.format,
    fileName: row.fileName,
    acceptedRows: row.acceptedRows,
    rejectedRows: row.rejectedRows,
    issues: (row.issues ?? []) as WorkImport['issues'],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
}

function toExport(row: typeof w.workExports.$inferSelect): WorkExport {
  return {
    id: row.id,
    status: 'succeeded',
    entityType: row.entityType,
    format: row.format === 'xlsx' ? 'xlsx' : 'csv',
    filter: (row.filter ?? {}) as Record<string, string>,
    contentBase64: row.contentBase64,
    contentType: row.contentType,
    fileName: row.fileName,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
}

function toDuplicate(row: typeof w.workDuplicates.$inferSelect): WorkDuplicate {
  return {
    id: row.id,
    entityType: row.entityType as RecordType,
    survivorId: row.survivorId,
    duplicateId: row.duplicateId,
    fields: (row.fields ?? []) as string[],
    deterministic: true,
    policy: row.policy,
    status: row.status as WorkDuplicate['status'],
    createdAt: row.createdAt,
  }
}

function toEvent(row: typeof w.workDuplicateEvents.$inferSelect): WorkDuplicateEvent {
  return {
    id: row.id,
    suggestionId: row.suggestionId,
    action: row.action === 'merged' ? 'merged' : 'rejected',
    actorId: row.actorId,
    at: row.at,
  }
}

function toView(row: typeof w.workViews.$inferSelect): WorkView {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    target: row.target as WorkView['target'],
    query: (row.query ?? {}) as Record<string, string>,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}
