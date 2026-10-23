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
import { eq, sql } from 'drizzle-orm'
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
          (next, audits) => save(tx, workspaceId, next, audits),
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

async function save(db: Db, workspaceId: string, state: WorkState, audits: AuditDraft[]) {
  await replace(
    db,
    w.workTasks,
    workspaceId,
    state.tasks.map((task) => ({ ...task, workspaceId })),
  )
  await replace(
    db,
    w.workNotes,
    workspaceId,
    state.notes.map((note) => ({ ...note, workspaceId })),
  )
  await replace(
    db,
    w.workActivities,
    workspaceId,
    state.activities.map((row) => ({ ...row, workspaceId })),
  )
  await replace(
    db,
    w.workLinks,
    workspaceId,
    state.links.map((link) => ({ ...link, workspaceId })),
  )
  await replace(
    db,
    w.workRecords,
    workspaceId,
    state.records.map((row) => ({ ...row, workspaceId, fields: row.fields, tags: row.tags })),
  )
  await replace(
    db,
    w.workAttachments,
    workspaceId,
    state.attachments.map((row) => ({ ...row, workspaceId })),
  )
  await replace(
    db,
    w.workImports,
    workspaceId,
    state.imports.map((row) => ({ ...row, workspaceId })),
  )
  await replace(
    db,
    w.workExports,
    workspaceId,
    state.exports.map((row) => ({ ...row, workspaceId, filter: row.filter })),
  )
  await replace(
    db,
    w.workDuplicates,
    workspaceId,
    state.duplicates.map((row) => ({ ...row, workspaceId, fields: row.fields })),
  )
  await replace(
    db,
    w.workDuplicateEvents,
    workspaceId,
    state.duplicateEvents.map((row) => ({ ...row, workspaceId })),
  )
  await replace(
    db,
    w.workViews,
    workspaceId,
    state.views.map((row) => ({ ...row, workspaceId, query: row.query })),
  )
  await replace(
    db,
    w.workIdempotency,
    workspaceId,
    state.idempotency.map((row) => ({ ...row, workspaceId, body: row.body })),
  )
  if (audits.length) {
    await db.insert(core.auditLog).values(audits.map((entry) => ({ ...entry, workspaceId })))
  }
}

async function replace(
  db: Db,
  table: { workspaceId: unknown },
  workspaceId: string,
  rows: unknown[],
) {
  const typed = table as unknown as { workspaceId: typeof w.workTasks.workspaceId }
  await db.delete(table as never).where(eq(typed.workspaceId, workspaceId))
  if (rows.length) await db.insert(table as never).values(rows as never)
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
