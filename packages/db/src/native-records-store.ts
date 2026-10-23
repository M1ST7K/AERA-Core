import {
  emptyNativeRecordsState,
  nativeAuditAction,
  reduceNativeRecords,
  type NativeAssociation,
  type NativeAuditEvent,
  type NativeCommand,
  type NativeCommandContext,
  type NativeCompany,
  type NativeContact,
  type NativeDeal,
  type NativeIdempotency,
  type NativeMerge,
  type NativePipeline,
  type NativePropertyDefinition,
  type NativePropertyType,
  type NativePropertyValue,
  type NativeRecordsResult,
  type NativeRecordsState,
  type NativeSavedView,
  type NativeStage,
  type NativeViewFilters,
} from '@aera/domain'
import type { AuditEntry } from '@aera/domain'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as s from './schema'
import type { AeraDatabase } from './store'

export interface NativeRecordsStore {
  run(
    workspaceId: string,
    command: NativeCommand,
    ctx: NativeCommandContext,
  ): Promise<NativeRecordsResult>
}

const NATIVE_ACTIONS = [
  'native_record_created',
  'native_record_updated',
  'native_record_deleted',
  'native_record_restored',
  'native_record_merged',
] as const

class SerialQueue {
  private chain = Promise.resolve()
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

export class MemoryNativeRecordsStore implements NativeRecordsStore {
  private readonly data = new Map<string, NativeRecordsState>()
  private readonly queues = new Map<string, SerialQueue>()

  async run(workspaceId: string, command: NativeCommand, ctx: NativeCommandContext) {
    const queue = this.queues.get(workspaceId) ?? new SerialQueue()
    this.queues.set(workspaceId, queue)
    return queue.enqueue(async () => {
      const current = this.data.get(workspaceId) ?? emptyNativeRecordsState()
      const next = reduceNativeRecords(current, command, ctx)
      this.data.set(workspaceId, next.state)
      return next.result
    })
  }
}

const iso = (value: string) => new Date(value).toISOString()

export class DrizzleNativeRecordsStore implements NativeRecordsStore {
  constructor(private readonly db: AeraDatabase) {}

  async run(workspaceId: string, command: NativeCommand, ctx: NativeCommandContext) {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`native-records:${workspaceId}`}))`,
      )
      const current = await loadState(tx, workspaceId)
      const next = reduceNativeRecords(current, command, ctx)
      await saveState(
        tx,
        workspaceId,
        next.state,
        current.audit.map((event) => event.id),
      )
      return next.result
    })
  }
}

type Tx = AeraDatabase

async function loadState(db: Tx, workspaceId: string): Promise<NativeRecordsState> {
  const where = (column: Parameters<typeof eq>[0]) => eq(column, workspaceId)
  const [
    contacts,
    companies,
    pipelines,
    stages,
    deals,
    properties,
    values,
    associations,
    views,
    merges,
    idempotency,
    audits,
  ] = await Promise.all([
    db.select().from(s.nativeContacts).where(where(s.nativeContacts.workspaceId)),
    db.select().from(s.nativeCompanies).where(where(s.nativeCompanies.workspaceId)),
    db.select().from(s.nativePipelines).where(where(s.nativePipelines.workspaceId)),
    db.select().from(s.nativeStages).where(where(s.nativeStages.workspaceId)),
    db.select().from(s.nativeDeals).where(where(s.nativeDeals.workspaceId)),
    db
      .select()
      .from(s.nativePropertyDefinitions)
      .where(where(s.nativePropertyDefinitions.workspaceId)),
    db.select().from(s.nativePropertyValues).where(where(s.nativePropertyValues.workspaceId)),
    db.select().from(s.nativeAssociations).where(where(s.nativeAssociations.workspaceId)),
    db.select().from(s.nativeSavedViews).where(where(s.nativeSavedViews.workspaceId)),
    db.select().from(s.nativeMerges).where(where(s.nativeMerges.workspaceId)),
    db.select().from(s.nativeIdempotency).where(where(s.nativeIdempotency.workspaceId)),
    db
      .select()
      .from(s.auditLog)
      .where(
        and(
          eq(s.auditLog.workspaceId, workspaceId),
          inArray(s.auditLog.action, [...NATIVE_ACTIONS]),
        ),
      ),
  ])
  return {
    contacts: contacts.map(toContact),
    companies: companies.map(toCompany),
    pipelines: pipelines.map(toPipeline),
    stages: stages.map(toStage),
    deals: deals.map(toDeal),
    properties: properties.map(toProperty),
    values: values.map(toValue),
    associations: associations.map(toAssociation),
    views: views.map(toView),
    merges: merges.map(toMerge),
    idempotency: idempotency.map(toIdempotency),
    audit: audits.map(toAudit).filter((event): event is NativeAuditEvent => event !== null),
  }
}

async function saveState(
  db: Tx,
  workspaceId: string,
  state: NativeRecordsState,
  previousAuditIds: string[],
) {
  await db.delete(s.nativeContacts).where(eq(s.nativeContacts.workspaceId, workspaceId))
  await db.delete(s.nativeCompanies).where(eq(s.nativeCompanies.workspaceId, workspaceId))
  await db.delete(s.nativePipelines).where(eq(s.nativePipelines.workspaceId, workspaceId))
  await db.delete(s.nativeStages).where(eq(s.nativeStages.workspaceId, workspaceId))
  await db.delete(s.nativeDeals).where(eq(s.nativeDeals.workspaceId, workspaceId))
  await db
    .delete(s.nativePropertyDefinitions)
    .where(eq(s.nativePropertyDefinitions.workspaceId, workspaceId))
  await db.delete(s.nativePropertyValues).where(eq(s.nativePropertyValues.workspaceId, workspaceId))
  await db.delete(s.nativeAssociations).where(eq(s.nativeAssociations.workspaceId, workspaceId))
  await db.delete(s.nativeSavedViews).where(eq(s.nativeSavedViews.workspaceId, workspaceId))
  await db.delete(s.nativeMerges).where(eq(s.nativeMerges.workspaceId, workspaceId))
  await db.delete(s.nativeIdempotency).where(eq(s.nativeIdempotency.workspaceId, workspaceId))
  if (state.contacts.length)
    await db
      .insert(s.nativeContacts)
      .values(state.contacts.map((row) => ({ ...fromContact(row), workspaceId })))
  if (state.companies.length)
    await db
      .insert(s.nativeCompanies)
      .values(state.companies.map((row) => ({ ...fromCompany(row), workspaceId })))
  if (state.pipelines.length)
    await db
      .insert(s.nativePipelines)
      .values(state.pipelines.map((row) => ({ ...fromPipeline(row), workspaceId })))
  if (state.stages.length)
    await db.insert(s.nativeStages).values(state.stages.map((row) => ({ ...row, workspaceId })))
  if (state.deals.length)
    await db
      .insert(s.nativeDeals)
      .values(state.deals.map((row) => ({ ...fromDeal(row), workspaceId })))
  if (state.properties.length)
    await db
      .insert(s.nativePropertyDefinitions)
      .values(state.properties.map((row) => ({ ...fromProperty(row), workspaceId })))
  if (state.values.length)
    await db
      .insert(s.nativePropertyValues)
      .values(state.values.map((row) => ({ ...fromValue(row), workspaceId })))
  if (state.associations.length)
    await db
      .insert(s.nativeAssociations)
      .values(state.associations.map((row) => ({ ...row, workspaceId })))
  if (state.views.length)
    await db
      .insert(s.nativeSavedViews)
      .values(state.views.map((row) => ({ ...fromView(row), workspaceId })))
  if (state.merges.length)
    await db.insert(s.nativeMerges).values(state.merges.map((row) => ({ ...row, workspaceId })))
  if (state.idempotency.length) {
    await db
      .insert(s.nativeIdempotency)
      .values(state.idempotency.map((row) => ({ ...row, workspaceId, body: row.body ?? null })))
  }
  const fresh = state.audit.filter((event) => !previousAuditIds.includes(event.id))
  if (fresh.length) {
    await db.insert(s.auditLog).values(
      fresh.map((event) => {
        const entry = auditEntry(event)
        return { ...entry, workspaceId, details: entry.details }
      }),
    )
  }
}

function auditEntry(event: NativeAuditEvent): Omit<AuditEntry, 'workspaceId'> {
  return {
    id: event.id,
    actorId: event.actorId,
    action: nativeAuditAction(event.action),
    targetType: `native_${event.object}`,
    targetId: event.objectId,
    at: event.at,
    details: {
      origin: event.origin,
      object: event.object,
      actionKind: event.action,
      before: JSON.stringify(event.before ?? null),
      after: JSON.stringify(event.after ?? null),
      correlationId: event.correlationId,
    },
  }
}

function toContact(row: typeof s.nativeContacts.$inferSelect): NativeContact {
  return {
    id: row.id,
    version: row.version,
    displayName: row.displayName,
    email: row.email,
    phone: row.phone,
    ownerId: row.ownerId,
    companyId: row.companyId,
    tags: asTags(row.tags),
    archived: row.archived,
    deletedAt: row.deletedAt ? iso(row.deletedAt) : null,
    mergedIntoId: row.mergedIntoId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function fromContact(row: NativeContact) {
  const { ...rest } = row
  return rest
}

function toCompany(row: typeof s.nativeCompanies.$inferSelect): NativeCompany {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    domain: row.domain,
    ownerId: row.ownerId,
    tags: asTags(row.tags),
    archived: row.archived,
    deletedAt: row.deletedAt ? iso(row.deletedAt) : null,
    mergedIntoId: row.mergedIntoId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function fromCompany(row: NativeCompany) {
  return row
}

function toPipeline(row: typeof s.nativePipelines.$inferSelect): NativePipeline {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    archived: row.archived,
    deletedAt: row.deletedAt ? iso(row.deletedAt) : null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function fromPipeline(row: NativePipeline) {
  return row
}

function toStage(row: typeof s.nativeStages.$inferSelect): NativeStage {
  return { ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) }
}

function toDeal(row: typeof s.nativeDeals.$inferSelect): NativeDeal {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    amountMinor: row.amountMinor,
    currency: row.currency,
    ownerId: row.ownerId,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    companyId: row.companyId,
    contactId: row.contactId,
    closeDate: row.closeDate,
    tags: asTags(row.tags),
    archived: row.archived,
    deletedAt: row.deletedAt ? iso(row.deletedAt) : null,
    mergedIntoId: row.mergedIntoId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function fromDeal(row: NativeDeal) {
  return row
}

function toProperty(
  row: typeof s.nativePropertyDefinitions.$inferSelect,
): NativePropertyDefinition {
  return {
    id: row.id,
    version: row.version,
    key: row.key,
    label: row.label,
    type: row.type as NativePropertyType,
    appliesTo: row.appliesTo as NativePropertyDefinition['appliesTo'],
    required: row.required,
    options: asTags(row.options),
    archived: row.archived,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function fromProperty(row: NativePropertyDefinition) {
  return row
}

function toValue(row: typeof s.nativePropertyValues.$inferSelect): NativePropertyValue {
  return {
    definitionId: row.definitionId,
    recordObject: row.recordObject as NativePropertyValue['recordObject'],
    recordId: row.recordId,
    key: row.key,
    type: row.type as NativePropertyType,
    valueText: row.valueText,
    valueNumber: row.valueNumber === null ? null : Number(row.valueNumber),
    valueBoolean: row.valueBoolean,
    amountMinor: row.amountMinor,
    currency: row.currency,
  }
}

function fromValue(row: NativePropertyValue) {
  return { ...row, valueNumber: row.valueNumber === null ? null : String(row.valueNumber) }
}

function toAssociation(row: typeof s.nativeAssociations.$inferSelect): NativeAssociation {
  return {
    id: row.id,
    type: row.type as NativeAssociation['type'],
    fromObject: row.fromObject as NativeAssociation['fromObject'],
    fromId: row.fromId,
    toObject: row.toObject as NativeAssociation['toObject'],
    toId: row.toId,
    createdAt: iso(row.createdAt),
  }
}

function toView(row: typeof s.nativeSavedViews.$inferSelect): NativeSavedView {
  return {
    id: row.id,
    version: row.version,
    object: row.object as NativeSavedView['object'],
    name: row.name,
    ownerId: row.ownerId,
    visibility: row.visibility === 'shared' ? 'shared' : 'personal',
    filters: row.filters as NativeViewFilters,
    sort: row.sort,
    layout: row.layout as NativeSavedView['layout'],
    columns: asTags(row.columns),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function fromView(row: NativeSavedView) {
  return row
}

function toMerge(row: typeof s.nativeMerges.$inferSelect): NativeMerge {
  return {
    id: row.id,
    object: row.object as NativeMerge['object'],
    targetId: row.targetId,
    sourceId: row.sourceId,
    match: row.match,
    actorId: row.actorId,
    at: iso(row.at),
  }
}

function toIdempotency(row: typeof s.nativeIdempotency.$inferSelect): NativeIdempotency {
  return {
    key: row.key,
    route: row.route,
    bodyHash: row.bodyHash,
    status: row.status,
    body: row.body,
  }
}

function toAudit(row: typeof s.auditLog.$inferSelect): NativeAuditEvent | null {
  const details = row.details as Record<string, string | number | boolean | null>
  if (typeof details.actionKind !== 'string' || typeof details.object !== 'string') return null
  return {
    id: row.id,
    actorId: row.actorId,
    at: iso(row.at),
    action: details.actionKind as NativeAuditEvent['action'],
    object: details.object,
    objectId: row.targetId,
    before: parseJson(details.before),
    after: parseJson(details.after),
    origin: (typeof details.origin === 'string'
      ? details.origin
      : 'user') as NativeAuditEvent['origin'],
    correlationId: typeof details.correlationId === 'string' ? details.correlationId : null,
  }
}

function parseJson(value: string | number | boolean | null | undefined) {
  if (typeof value !== 'string') return null
  try {
    return JSON.parse(value) as unknown
  } catch {
    return null
  }
}

function asTags(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : []
}
