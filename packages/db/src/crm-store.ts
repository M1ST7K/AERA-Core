import type {
  CrmAssociation,
  CrmAuditEvent,
  CrmCompany,
  CrmContact,
  CrmDeal,
  CrmObjectType,
  CrmPipeline,
  CrmPropertyDefinition,
  CrmRecord,
  CrmStage,
  CrmTag,
} from '@aera/domain'
import { crmDisplayName } from '@aera/domain'
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import * as c from './crm-schema'
import type { AeraDatabase } from './store'

/**
 * Persistence for native CRM records. The store is dumb on purpose: validation, permissions and
 * the before/after of audit events belong to CrmService. Every method is scoped by workspaceId;
 * a mutation and its audit events commit together.
 */

export const CRM_SORT_KEYS = [
  'updatedAt',
  'createdAt',
  'name',
  'amount',
  'expectedCloseDate',
] as const
export type CrmSortKey = (typeof CRM_SORT_KEYS)[number]

export type CrmListQuery = {
  q?: string
  /** Digits-only contact phone match; exact except Russian +7/8 trunk equivalence. */
  phoneDigits?: string
  /** null = unassigned only. */
  ownerUserId?: string | null
  tagId?: string
  pipelineId?: string
  stageId?: string
  /** Contacts whose primary company is this one. */
  primaryCompanyId?: string
  /** Records associated (either direction) with this record. */
  associatedWith?: { type: string; id: string }
  deleted?: 'exclude' | 'only'
  /** Only records with updatedAt at or after this instant (incremental readers). */
  updatedSince?: string
  sort: CrmSortKey
  direction: 'asc' | 'desc'
  cursor?: string
  /** 1..100 */
  limit: number
  /**
   * Applied before the page limit. Undefined means every owner. An empty list matches nothing,
   * so a scope of `none` cannot leak a page of records.
   */
  ownerUserIds?: readonly string[]
}

export type CrmPage<T> = { items: T[]; nextCursor: string | null }

export type CrmDealPeriodTotal = {
  ownerUserId: string | null
  stageId: string
  /** Created inside the period. */
  created: number
  /** Closed inside the period. */
  closed: number
  /** Known closed amounts in the requested currency. */
  closedAmountMinor: number
  /** Closed without an amount or in another currency. */
  closedAmountUnknown: number
  /** Days from creation to close, summed over `cycleCount` closed deals. */
  cycleDaysSum: number
  cycleCount: number
}

export type CrmDealTotal = {
  ownerUserId: string | null
  stageId: string
  count: number
  amountMinor: number
}

export type CrmIdempotency = { scope: string; key: string }

export type CrmInsertResult =
  { kind: 'ok'; record: CrmRecord } | { kind: 'replay'; record: CrmRecord }

export type CrmUpdateResult =
  { kind: 'ok'; record: CrmRecord } | { kind: 'missing' } | { kind: 'conflict'; current: CrmRecord }

export type CrmAuditQuery = {
  refs: ReadonlyArray<{ objectType: string; objectId: string }>
  cursor?: string
  limit: number
}

export interface CrmStore {
  getRecord(workspaceId: string, type: CrmObjectType, id: string): Promise<CrmRecord | undefined>
  getRecords(workspaceId: string, type: CrmObjectType, ids: readonly string[]): Promise<CrmRecord[]>
  listRecords(
    workspaceId: string,
    type: CrmObjectType,
    query: CrmListQuery,
  ): Promise<CrmPage<CrmRecord>>
  /** With an idempotency key already used, nothing is written and the first record returns. */
  insertRecord(
    record: CrmRecord,
    audit: readonly CrmAuditEvent[],
    idempotency?: CrmIdempotency,
  ): Promise<CrmInsertResult>
  /** Writes `next` only when the stored version equals `expectedVersion`. */
  updateRecord(
    next: CrmRecord,
    expectedVersion: number,
    audit: readonly CrmAuditEvent[],
  ): Promise<CrmUpdateResult>
  countDealsInStage(workspaceId: string, stageId: string): Promise<number>
  /**
   * Live deals grouped by owner and stage, counted in the database; `amountMinor` sums only
   * known amounts in `currency`.
   */
  dealTotals(
    workspaceId: string,
    options: { currency: string; ownerUserIds?: readonly string[] },
  ): Promise<CrmDealTotal[]>
  /** Deals created or closed in [from, to), grouped by owner and stage. */
  dealPeriodTotals(
    workspaceId: string,
    options: { from: string; to: string; currency: string; ownerUserIds?: readonly string[] },
  ): Promise<CrmDealPeriodTotal[]>
  countDealsInPipeline(workspaceId: string, pipelineId: string): Promise<number>
  /** Deals closed in [from, to), grouped by stage and lost reason (null when none was given). */
  dealLostReasons(
    workspaceId: string,
    options: { from: string; to: string; ownerUserIds?: readonly string[] },
  ): Promise<Array<{ stageId: string; lostReason: string | null; count: number }>>

  listPipelines(workspaceId: string): Promise<CrmPipeline[]>
  listStages(workspaceId: string, pipelineId?: string): Promise<CrmStage[]>
  /** Inserts a pipeline with its stages; making it default clears the previous default. */
  insertPipeline(
    pipeline: CrmPipeline,
    stages: readonly CrmStage[],
    audit: readonly CrmAuditEvent[],
  ): Promise<void>
  updatePipeline(pipeline: CrmPipeline, audit: readonly CrmAuditEvent[]): Promise<void>
  insertStage(stage: CrmStage, audit: readonly CrmAuditEvent[]): Promise<void>
  updateStages(stages: readonly CrmStage[], audit: readonly CrmAuditEvent[]): Promise<void>
  deleteStage(workspaceId: string, stageId: string, audit: readonly CrmAuditEvent[]): Promise<void>

  listProperties(workspaceId: string, objectType?: string): Promise<CrmPropertyDefinition[]>
  /** False when the key already exists for that object type. */
  insertProperty(
    definition: CrmPropertyDefinition,
    audit: readonly CrmAuditEvent[],
  ): Promise<boolean>
  updateProperty(definition: CrmPropertyDefinition, audit: readonly CrmAuditEvent[]): Promise<void>

  listTags(workspaceId: string): Promise<CrmTag[]>
  /** Returns the existing tag when the name (case-insensitive) is taken. */
  insertTag(tag: CrmTag, audit: readonly CrmAuditEvent[]): Promise<CrmTag>

  listAssociations(
    workspaceId: string,
    ref: { type: string; id: string },
  ): Promise<CrmAssociation[]>
  /** Every live association of the workspace, oldest first. */
  listWorkspaceAssociations(workspaceId: string, since?: string): Promise<CrmAssociation[]>
  /** Returns the live association for the pair when it already exists. */
  insertAssociation(
    association: CrmAssociation,
    audit: readonly CrmAuditEvent[],
  ): Promise<{ association: CrmAssociation; created: boolean }>
  getAssociation(workspaceId: string, id: string): Promise<CrmAssociation | undefined>
  deleteAssociation(
    workspaceId: string,
    id: string,
    at: string,
    audit: readonly CrmAuditEvent[],
  ): Promise<boolean>

  appendAudit(events: readonly CrmAuditEvent[]): Promise<void>
  /** Newest first (at desc, id desc). */
  listAudit(workspaceId: string, query: CrmAuditQuery): Promise<CrmPage<CrmAuditEvent>>
}

// ---------------------------------------------------------------------------------------------
// Cursors

type CursorValue = string | number
type Cursor = { v: CursorValue; id: string }

export function encodeCrmCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

/** Undefined for anything that is not a cursor this store produced. */
export function decodeCrmCursor(value: string): Cursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object') return undefined
    const { v, id } = parsed as Record<string, unknown>
    if ((typeof v !== 'string' && typeof v !== 'number') || typeof id !== 'string') return undefined
    return { v, id }
  } catch {
    return undefined
  }
}

const NO_AMOUNT = -1
const NO_CLOSE_DATE = '9999-12-31'

/** The value a record sorts by; null amounts and dates sort as fixed sentinels. */
export function crmSortValue(record: CrmRecord, sort: CrmSortKey): CursorValue {
  switch (sort) {
    case 'updatedAt':
      return record.updatedAt
    case 'createdAt':
      return record.createdAt
    case 'name':
      return crmDisplayName(record).toLowerCase()
    case 'amount':
      return record.objectType === 'deal' ? (record.amountMinor ?? NO_AMOUNT) : NO_AMOUNT
    case 'expectedCloseDate':
      return record.objectType === 'deal'
        ? (record.expectedCloseDate ?? NO_CLOSE_DATE)
        : NO_CLOSE_DATE
  }
}

const compare = (a: CursorValue, b: CursorValue) =>
  typeof a === 'number' && typeof b === 'number'
    ? a - b
    : String(a) < String(b)
      ? -1
      : String(a) > String(b)
        ? 1
        : 0

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// ---------------------------------------------------------------------------------------------
// Row mapping

const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value ? iso(value) : null)

type RecordRowBase = {
  id: string
  workspaceId: string
  ownerUserId: string | null
  sortName: string
  properties: unknown
  version: number
  createdAt: string
  updatedAt: string
  createdBy: string | null
  updatedBy: string | null
  deletedAt: string | null
}

function baseFromRow(row: RecordRowBase, tagIds: string[]) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    properties: (row.properties ?? {}) as CrmRecord['properties'],
    tagIds,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    deletedAt: isoOrNull(row.deletedAt),
  }
}

function baseToRow(record: CrmRecord) {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    ownerUserId: record.ownerUserId,
    sortName: crmDisplayName(record).toLowerCase(),
    properties: record.properties,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    createdBy: record.createdBy,
    updatedBy: record.updatedBy,
    deletedAt: record.deletedAt,
  }
}

const contactFromRow = (row: typeof c.crmContacts.$inferSelect, tagIds: string[]): CrmContact => ({
  ...baseFromRow(row, tagIds),
  objectType: 'contact',
  firstName: row.firstName,
  lastName: row.lastName,
  email: row.email,
  phone: row.phone,
  jobTitle: row.jobTitle,
  primaryCompanyId: row.primaryCompanyId,
})

const companyFromRow = (row: typeof c.crmCompanies.$inferSelect, tagIds: string[]): CrmCompany => ({
  ...baseFromRow(row, tagIds),
  objectType: 'company',
  name: row.name,
  domain: row.domain,
  industry: row.industry,
  phone: row.phone,
})

const dealFromRow = (row: typeof c.crmDeals.$inferSelect, tagIds: string[]): CrmDeal => ({
  ...baseFromRow(row, tagIds),
  objectType: 'deal',
  name: row.name,
  pipelineId: row.pipelineId,
  stageId: row.stageId,
  amountMinor: row.amountMinor,
  currency: row.currency,
  amountSource: row.amountSource,
  expectedCloseDate: row.expectedCloseDate,
  stageChangedAt: iso(row.stageChangedAt),
  closedAt: isoOrNull(row.closedAt),
  lostReason: row.lostReason ?? null,
  source: row.source ?? null,
})

function recordToRow(record: CrmRecord) {
  const base = baseToRow(record)
  switch (record.objectType) {
    case 'contact':
      return {
        ...base,
        firstName: record.firstName,
        lastName: record.lastName,
        email: record.email,
        phone: record.phone,
        jobTitle: record.jobTitle,
        primaryCompanyId: record.primaryCompanyId,
      }
    case 'company':
      return {
        ...base,
        name: record.name,
        domain: record.domain,
        industry: record.industry,
        phone: record.phone,
      }
    case 'deal':
      return {
        ...base,
        name: record.name,
        pipelineId: record.pipelineId,
        stageId: record.stageId,
        amountMinor: record.amountMinor,
        currency: record.currency,
        amountSource: record.amountSource,
        expectedCloseDate: record.expectedCloseDate,
        stageChangedAt: record.stageChangedAt,
        closedAt: record.closedAt,
        lostReason: record.lostReason ?? null,
        source: record.source ?? null,
      }
  }
}

type AnyRecordTable = typeof c.crmContacts | typeof c.crmCompanies | typeof c.crmDeals

const TABLES: Record<CrmObjectType, AnyRecordTable> = {
  contact: c.crmContacts,
  company: c.crmCompanies,
  deal: c.crmDeals,
}

function fromRow(type: CrmObjectType, row: unknown, tagIds: string[]): CrmRecord {
  if (type === 'contact') return contactFromRow(row as typeof c.crmContacts.$inferSelect, tagIds)
  if (type === 'company') return companyFromRow(row as typeof c.crmCompanies.$inferSelect, tagIds)
  return dealFromRow(row as typeof c.crmDeals.$inferSelect, tagIds)
}

const pipelineFromRow = (row: typeof c.crmPipelines.$inferSelect): CrmPipeline => ({
  ...row,
  archivedAt: isoOrNull(row.archivedAt),
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const stageFromRow = (row: typeof c.crmPipelineStages.$inferSelect): CrmStage => ({
  ...row,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const propertyFromRow = (
  row: typeof c.crmPropertyDefinitions.$inferSelect,
): CrmPropertyDefinition => ({
  ...row,
  type: row.type as CrmPropertyDefinition['type'],
  options: (row.options ?? []) as CrmPropertyDefinition['options'],
  archivedAt: isoOrNull(row.archivedAt),
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const tagFromRow = (row: typeof c.crmTags.$inferSelect): CrmTag => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  color: row.color,
  createdAt: iso(row.createdAt),
})

const associationFromRow = (row: typeof c.crmAssociations.$inferSelect): CrmAssociation => ({
  ...row,
  createdAt: iso(row.createdAt),
  deletedAt: isoOrNull(row.deletedAt),
})

const auditFromRow = (row: typeof c.crmAuditEvents.$inferSelect): CrmAuditEvent => ({
  ...row,
  at: iso(row.at),
  before: (row.before ?? null) as CrmAuditEvent['before'],
  after: (row.after ?? null) as CrmAuditEvent['after'],
})

const UNIQUE_VIOLATION = '23505'
function pgErrorCode(error: unknown): string | undefined {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

const likePattern = (q: string) => `%${q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`

type Tx = Parameters<Parameters<AeraDatabase['transaction']>[0]>[0]

/** Writes CRM audit events inside a caller's transaction (other modules reuse this). */
export async function insertCrmAudit(
  tx: Pick<AeraDatabase, 'insert'>,
  events: readonly CrmAuditEvent[],
): Promise<void> {
  if (events.length) await tx.insert(c.crmAuditEvents).values(events.map((e) => ({ ...e })))
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL

export class DrizzleCrmStore implements CrmStore {
  constructor(private readonly db: AeraDatabase) {}

  private async tagIdsFor(
    workspaceId: string,
    type: CrmObjectType,
    ids: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>()
    if (!ids.length) return map
    const rows = await this.db
      .select({ objectId: c.crmRecordTags.objectId, tagId: c.crmRecordTags.tagId })
      .from(c.crmRecordTags)
      .where(
        and(
          eq(c.crmRecordTags.workspaceId, workspaceId),
          eq(c.crmRecordTags.objectType, type),
          inArray(c.crmRecordTags.objectId, [...ids]),
        ),
      )
      .orderBy(asc(c.crmRecordTags.tagId))
    for (const row of rows) map.set(row.objectId, [...(map.get(row.objectId) ?? []), row.tagId])
    return map
  }

  private async hydrate(workspaceId: string, type: CrmObjectType, rows: readonly { id: string }[]) {
    const tags = await this.tagIdsFor(
      workspaceId,
      type,
      rows.map((row) => row.id),
    )
    return rows.map((row) => fromRow(type, row, tags.get(row.id) ?? []))
  }

  async getRecord(workspaceId: string, type: CrmObjectType, id: string) {
    return (await this.getRecords(workspaceId, type, [id]))[0]
  }

  async getRecords(workspaceId: string, type: CrmObjectType, ids: readonly string[]) {
    if (!ids.length) return []
    const table = TABLES[type]
    const rows = await this.db
      .select()
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), inArray(table.id, [...ids])))
    return this.hydrate(workspaceId, type, rows)
  }

  private sortExpression(type: CrmObjectType, sort: CrmSortKey): SQL {
    const table = TABLES[type]
    if (sort === 'updatedAt') return sql`${table.updatedAt}`
    if (sort === 'createdAt') return sql`${table.createdAt}`
    if (sort === 'name') return sql`${table.sortName} collate "C"`
    if (type !== 'deal')
      return sort === 'amount' ? sql`${NO_AMOUNT}::bigint` : sql`${NO_CLOSE_DATE}`
    return sort === 'amount'
      ? sql`coalesce(${c.crmDeals.amountMinor}, ${NO_AMOUNT})`
      : sql`coalesce(${c.crmDeals.expectedCloseDate}, ${NO_CLOSE_DATE}) collate "C"`
  }

  private cursorValue(sort: CrmSortKey, value: CursorValue): SQL {
    if (sort === 'updatedAt' || sort === 'createdAt') return sql`${String(value)}::timestamptz`
    if (sort === 'amount') return sql`${Number(value)}::bigint`
    return sql`${String(value)} collate "C"`
  }

  async listRecords(workspaceId: string, type: CrmObjectType, query: CrmListQuery) {
    const table = TABLES[type]
    const filters: SQL[] = [eq(table.workspaceId, workspaceId)]
    filters.push(query.deleted === 'only' ? isNotNull(table.deletedAt) : isNull(table.deletedAt))
    if (query.updatedSince) filters.push(gte(table.updatedAt, query.updatedSince))
    if (query.ownerUserId === null) filters.push(isNull(table.ownerUserId))
    else if (query.ownerUserId) filters.push(eq(table.ownerUserId, query.ownerUserId))
    if (query.ownerUserIds) {
      filters.push(
        query.ownerUserIds.length === 0
          ? sql`false`
          : inArray(table.ownerUserId, [...query.ownerUserIds]),
      )
    }
    if (query.q?.trim()) {
      const pattern = likePattern(query.q.trim())
      const searchable: PgColumn[] = [table.sortName as PgColumn]
      if (type === 'contact') searchable.push(c.crmContacts.email, c.crmContacts.phone)
      if (type === 'company') searchable.push(c.crmCompanies.domain, c.crmCompanies.phone)
      filters.push(or(...searchable.map((column) => sql`lower(${column}) like ${pattern}`))!)
    }
    if (query.phoneDigits !== undefined) {
      const digits = query.phoneDigits.replace(/\D/g, '')
      if (type !== 'contact' || digits.length < 10 || digits.length > 16) {
        filters.push(sql`false`)
      } else {
        const normalized = sql`regexp_replace(coalesce(${c.crmContacts.phone}, ''), '[^0-9]', '', 'g')`
        const russianTrunk = digits.length === 11 && /^[78]/.test(digits)
        filters.push(russianTrunk
          ? sql`(${normalized} = ${digits} or (char_length(${normalized}) = 11 and left(${normalized}, 1) in ('7', '8') and right(${normalized}, 10) = ${digits.slice(1)}))`
          : sql`${normalized} = ${digits}`)
      }
    }
    if (query.tagId)
      filters.push(
        sql`exists (select 1 from ${c.crmRecordTags} where ${c.crmRecordTags.workspaceId} = ${workspaceId} and ${c.crmRecordTags.objectType} = ${type} and ${c.crmRecordTags.objectId} = ${table.id} and ${c.crmRecordTags.tagId} = ${query.tagId})`,
      )
    if (type === 'deal' && query.pipelineId)
      filters.push(eq(c.crmDeals.pipelineId, query.pipelineId))
    if (type === 'deal' && query.stageId) filters.push(eq(c.crmDeals.stageId, query.stageId))
    if (type === 'contact' && query.primaryCompanyId)
      filters.push(eq(c.crmContacts.primaryCompanyId, query.primaryCompanyId))
    if (query.associatedWith) {
      const a = c.crmAssociations
      const { type: otherType, id: otherId } = query.associatedWith
      filters.push(
        sql`exists (select 1 from ${a} where ${a.workspaceId} = ${workspaceId} and ${a.deletedAt} is null and ((${a.fromType} = ${type} and ${a.fromId} = ${table.id} and ${a.toType} = ${otherType} and ${a.toId} = ${otherId}) or (${a.toType} = ${type} and ${a.toId} = ${table.id} and ${a.fromType} = ${otherType} and ${a.fromId} = ${otherId})))`,
      )
    }
    const expression = this.sortExpression(type, query.sort)
    const cursor = query.cursor ? decodeCrmCursor(query.cursor) : undefined
    if (cursor) {
      const value = this.cursorValue(query.sort, cursor.v)
      filters.push(
        query.direction === 'desc'
          ? sql`(${expression} < ${value} or (${expression} = ${value} and ${table.id} collate "C" < ${cursor.id} collate "C"))`
          : sql`(${expression} > ${value} or (${expression} = ${value} and ${table.id} collate "C" > ${cursor.id} collate "C"))`,
      )
    }
    const order = query.direction === 'desc' ? desc : asc
    const rows = await this.db
      .select()
      .from(table)
      .where(and(...filters))
      .orderBy(order(expression), order(sql`${table.id} collate "C"`))
      .limit(query.limit + 1)
    const items = await this.hydrate(workspaceId, type, rows.slice(0, query.limit))
    const last = items[items.length - 1]
    return {
      items,
      nextCursor:
        rows.length > query.limit && last
          ? encodeCrmCursor({ v: crmSortValue(last, query.sort), id: last.id })
          : null,
    }
  }

  private async syncTags(tx: Tx, record: CrmRecord) {
    await tx
      .delete(c.crmRecordTags)
      .where(
        and(
          eq(c.crmRecordTags.workspaceId, record.workspaceId),
          eq(c.crmRecordTags.objectType, record.objectType),
          eq(c.crmRecordTags.objectId, record.id),
        ),
      )
    if (record.tagIds.length)
      await tx.insert(c.crmRecordTags).values(
        record.tagIds.map((tagId) => ({
          workspaceId: record.workspaceId,
          objectType: record.objectType,
          objectId: record.id,
          tagId,
          createdAt: record.updatedAt,
        })),
      )
  }

  async insertRecord(
    record: CrmRecord,
    audit: readonly CrmAuditEvent[],
    idempotency?: CrmIdempotency,
  ): Promise<CrmInsertResult> {
    const table = TABLES[record.objectType]
    const replayed = await this.db.transaction(async (tx) => {
      if (idempotency) {
        const claimed = await tx
          .insert(c.crmIdempotencyKeys)
          .values({
            workspaceId: record.workspaceId,
            scope: idempotency.scope,
            key: idempotency.key,
            responseObjectId: record.id,
            createdAt: record.createdAt,
          })
          .onConflictDoNothing()
          .returning({ id: c.crmIdempotencyKeys.responseObjectId })
        if (!claimed.length) {
          const [existing] = await tx
            .select({ id: c.crmIdempotencyKeys.responseObjectId })
            .from(c.crmIdempotencyKeys)
            .where(
              and(
                eq(c.crmIdempotencyKeys.workspaceId, record.workspaceId),
                eq(c.crmIdempotencyKeys.scope, idempotency.scope),
                eq(c.crmIdempotencyKeys.key, idempotency.key),
              ),
            )
          return existing?.id ?? null
        }
      }
      await tx.insert(table).values(recordToRow(record) as never)
      await this.syncTags(tx, record)
      await insertCrmAudit(tx, audit)
      return null
    })
    if (replayed) {
      const existing = await this.getRecord(record.workspaceId, record.objectType, replayed)
      if (existing) return { kind: 'replay', record: existing }
    }
    return {
      kind: 'ok',
      record: (await this.getRecord(record.workspaceId, record.objectType, record.id))!,
    }
  }

  async updateRecord(
    next: CrmRecord,
    expectedVersion: number,
    audit: readonly CrmAuditEvent[],
  ): Promise<CrmUpdateResult> {
    const table = TABLES[next.objectType]
    const updated = await this.db.transaction(async (tx) => {
      const { id: _id, workspaceId: _ws, createdAt: _c, createdBy: _cb, ...row } = recordToRow(next)
      const rows = await tx
        .update(table)
        .set(row as never)
        .where(
          and(
            eq(table.workspaceId, next.workspaceId),
            eq(table.id, next.id),
            eq(table.version, expectedVersion),
          ),
        )
        .returning({ id: table.id })
      if (!rows.length) return false
      await this.syncTags(tx, next)
      await insertCrmAudit(tx, audit)
      return true
    })
    const current = await this.getRecord(next.workspaceId, next.objectType, next.id)
    if (!current) return { kind: 'missing' }
    return updated ? { kind: 'ok', record: current } : { kind: 'conflict', current }
  }

  async dealTotals(
    workspaceId: string,
    options: { currency: string; ownerUserIds?: readonly string[] },
  ) {
    const d = c.crmDeals
    if (options.ownerUserIds && options.ownerUserIds.length === 0) return []
    const rows = await this.db
      .select({
        ownerUserId: d.ownerUserId,
        stageId: d.stageId,
        count: count(),
        amountMinor: sql<string>`coalesce(sum(${d.amountMinor}) filter (where ${d.currency} = ${options.currency} and ${d.amountMinor} is not null), 0)`,
      })
      .from(d)
      .where(
        and(
          eq(d.workspaceId, workspaceId),
          isNull(d.deletedAt),
          ...(options.ownerUserIds ? [inArray(d.ownerUserId, [...options.ownerUserIds])] : []),
        ),
      )
      .groupBy(d.ownerUserId, d.stageId)
    return rows.map((row) => ({
      ownerUserId: row.ownerUserId,
      stageId: row.stageId,
      count: Number(row.count),
      amountMinor: Number(row.amountMinor),
    }))
  }

  async dealPeriodTotals(
    workspaceId: string,
    options: { from: string; to: string; currency: string; ownerUserIds?: readonly string[] },
  ) {
    const d = c.crmDeals
    if (options.ownerUserIds && options.ownerUserIds.length === 0) return []
    const created = sql`(${d.createdAt} >= ${options.from} and ${d.createdAt} < ${options.to})`
    const closed = sql`(${d.closedAt} >= ${options.from} and ${d.closedAt} < ${options.to})`
    const known = sql`(${d.amountMinor} is not null and ${d.currency} = ${options.currency})`
    const cycle = sql`(${closed} and ${d.closedAt} >= ${d.createdAt})`
    const rows = await this.db
      .select({
        ownerUserId: d.ownerUserId,
        stageId: d.stageId,
        created: sql<string>`count(*) filter (where ${created})`,
        closed: sql<string>`count(*) filter (where ${closed})`,
        closedAmountMinor: sql<string>`coalesce(sum(${d.amountMinor}) filter (where ${closed} and ${known}), 0)`,
        closedAmountUnknown: sql<string>`count(*) filter (where ${closed} and not ${known})`,
        cycleDaysSum: sql<string>`coalesce(sum(extract(epoch from (${d.closedAt} - ${d.createdAt})) / 86400) filter (where ${cycle}), 0)`,
        cycleCount: sql<string>`count(*) filter (where ${cycle})`,
      })
      .from(d)
      .where(
        and(
          eq(d.workspaceId, workspaceId),
          isNull(d.deletedAt),
          or(created, closed),
          ...(options.ownerUserIds ? [inArray(d.ownerUserId, [...options.ownerUserIds])] : []),
        ),
      )
      .groupBy(d.ownerUserId, d.stageId)
    return rows.map((row) => ({
      ownerUserId: row.ownerUserId,
      stageId: row.stageId,
      created: Number(row.created),
      closed: Number(row.closed),
      closedAmountMinor: Number(row.closedAmountMinor),
      closedAmountUnknown: Number(row.closedAmountUnknown),
      cycleDaysSum: Number(row.cycleDaysSum),
      cycleCount: Number(row.cycleCount),
    }))
  }

  async dealLostReasons(
    workspaceId: string,
    options: { from: string; to: string; ownerUserIds?: readonly string[] },
  ) {
    const d = c.crmDeals
    if (options.ownerUserIds && options.ownerUserIds.length === 0) return []
    const rows = await this.db
      .select({ stageId: d.stageId, lostReason: d.lostReason, count: count() })
      .from(d)
      .where(
        and(
          eq(d.workspaceId, workspaceId),
          isNull(d.deletedAt),
          sql`${d.closedAt} >= ${options.from} and ${d.closedAt} < ${options.to}`,
          ...(options.ownerUserIds ? [inArray(d.ownerUserId, [...options.ownerUserIds])] : []),
        ),
      )
      .groupBy(d.stageId, d.lostReason)
    return rows.map((row) => ({
      stageId: row.stageId,
      lostReason: row.lostReason?.trim() || null,
      count: Number(row.count),
    }))
  }

  async countDealsInStage(workspaceId: string, stageId: string) {
    const [row] = await this.db
      .select({ value: count() })
      .from(c.crmDeals)
      .where(and(eq(c.crmDeals.workspaceId, workspaceId), eq(c.crmDeals.stageId, stageId)))
    return Number(row?.value ?? 0)
  }

  async countDealsInPipeline(workspaceId: string, pipelineId: string) {
    const [row] = await this.db
      .select({ value: count() })
      .from(c.crmDeals)
      .where(
        and(
          eq(c.crmDeals.workspaceId, workspaceId),
          eq(c.crmDeals.pipelineId, pipelineId),
          isNull(c.crmDeals.deletedAt),
        ),
      )
    return Number(row?.value ?? 0)
  }

  async listPipelines(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(c.crmPipelines)
      .where(eq(c.crmPipelines.workspaceId, workspaceId))
      .orderBy(asc(c.crmPipelines.position), sql`${c.crmPipelines.id} collate "C"`)
    return rows.map(pipelineFromRow)
  }

  async listStages(workspaceId: string, pipelineId?: string) {
    const rows = await this.db
      .select()
      .from(c.crmPipelineStages)
      .where(
        and(
          eq(c.crmPipelineStages.workspaceId, workspaceId),
          pipelineId ? eq(c.crmPipelineStages.pipelineId, pipelineId) : undefined,
        ),
      )
      .orderBy(
        sql`${c.crmPipelineStages.pipelineId} collate "C"`,
        asc(c.crmPipelineStages.position),
        sql`${c.crmPipelineStages.id} collate "C"`,
      )
    return rows.map(stageFromRow)
  }

  private async clearDefault(tx: Tx, workspaceId: string, exceptId: string) {
    await tx
      .update(c.crmPipelines)
      .set({ isDefault: false })
      .where(
        and(
          eq(c.crmPipelines.workspaceId, workspaceId),
          eq(c.crmPipelines.isDefault, true),
          sql`${c.crmPipelines.id} <> ${exceptId}`,
        ),
      )
  }

  async insertPipeline(
    pipeline: CrmPipeline,
    stages: readonly CrmStage[],
    audit: readonly CrmAuditEvent[],
  ) {
    await this.db.transaction(async (tx) => {
      if (pipeline.isDefault) await this.clearDefault(tx, pipeline.workspaceId, pipeline.id)
      await tx.insert(c.crmPipelines).values(pipeline)
      if (stages.length) await tx.insert(c.crmPipelineStages).values(stages.map((s) => ({ ...s })))
      await insertCrmAudit(tx, audit)
    })
  }

  async updatePipeline(pipeline: CrmPipeline, audit: readonly CrmAuditEvent[]) {
    await this.db.transaction(async (tx) => {
      if (pipeline.isDefault) await this.clearDefault(tx, pipeline.workspaceId, pipeline.id)
      const { id, workspaceId, createdAt: _c, ...rest } = pipeline
      await tx
        .update(c.crmPipelines)
        .set(rest)
        .where(and(eq(c.crmPipelines.workspaceId, workspaceId), eq(c.crmPipelines.id, id)))
      await insertCrmAudit(tx, audit)
    })
  }

  async insertStage(stage: CrmStage, audit: readonly CrmAuditEvent[]) {
    await this.db.transaction(async (tx) => {
      await tx.insert(c.crmPipelineStages).values(stage)
      await insertCrmAudit(tx, audit)
    })
  }

  async updateStages(stages: readonly CrmStage[], audit: readonly CrmAuditEvent[]) {
    await this.db.transaction(async (tx) => {
      for (const stage of stages) {
        const { id, workspaceId, pipelineId: _p, createdAt: _c, ...rest } = stage
        await tx
          .update(c.crmPipelineStages)
          .set(rest)
          .where(
            and(eq(c.crmPipelineStages.workspaceId, workspaceId), eq(c.crmPipelineStages.id, id)),
          )
      }
      await insertCrmAudit(tx, audit)
    })
  }

  async deleteStage(workspaceId: string, stageId: string, audit: readonly CrmAuditEvent[]) {
    await this.db.transaction(async (tx) => {
      await tx
        .delete(c.crmPipelineStages)
        .where(
          and(
            eq(c.crmPipelineStages.workspaceId, workspaceId),
            eq(c.crmPipelineStages.id, stageId),
          ),
        )
      await insertCrmAudit(tx, audit)
    })
  }

  async listProperties(workspaceId: string, objectType?: string) {
    const rows = await this.db
      .select()
      .from(c.crmPropertyDefinitions)
      .where(
        and(
          eq(c.crmPropertyDefinitions.workspaceId, workspaceId),
          objectType ? eq(c.crmPropertyDefinitions.objectType, objectType) : undefined,
        ),
      )
      .orderBy(
        sql`${c.crmPropertyDefinitions.objectType} collate "C"`,
        asc(c.crmPropertyDefinitions.position),
        sql`${c.crmPropertyDefinitions.id} collate "C"`,
      )
    return rows.map(propertyFromRow)
  }

  async insertProperty(definition: CrmPropertyDefinition, audit: readonly CrmAuditEvent[]) {
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(c.crmPropertyDefinitions).values(definition)
        await insertCrmAudit(tx, audit)
      })
      return true
    } catch (error) {
      if (pgErrorCode(error) === UNIQUE_VIOLATION) return false
      throw error
    }
  }

  async updateProperty(definition: CrmPropertyDefinition, audit: readonly CrmAuditEvent[]) {
    await this.db.transaction(async (tx) => {
      const {
        id,
        workspaceId,
        objectType: _o,
        key: _k,
        type: _t,
        createdAt: _c,
        ...rest
      } = definition
      await tx
        .update(c.crmPropertyDefinitions)
        .set(rest)
        .where(
          and(
            eq(c.crmPropertyDefinitions.workspaceId, workspaceId),
            eq(c.crmPropertyDefinitions.id, id),
          ),
        )
      await insertCrmAudit(tx, audit)
    })
  }

  async listTags(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(c.crmTags)
      .where(eq(c.crmTags.workspaceId, workspaceId))
      .orderBy(sql`${c.crmTags.nameKey} collate "C"`)
    return rows.map(tagFromRow)
  }

  async insertTag(tag: CrmTag, audit: readonly CrmAuditEvent[]) {
    const nameKey = tag.name.toLowerCase()
    const inserted = await this.db.transaction(async (tx) => {
      const rows = await tx
        .insert(c.crmTags)
        .values({ ...tag, nameKey })
        .onConflictDoNothing()
        .returning({ id: c.crmTags.id })
      if (rows.length) await insertCrmAudit(tx, audit)
      return rows.length > 0
    })
    if (inserted) return tag
    const [existing] = await this.db
      .select()
      .from(c.crmTags)
      .where(and(eq(c.crmTags.workspaceId, tag.workspaceId), eq(c.crmTags.nameKey, nameKey)))
    return tagFromRow(existing!)
  }

  async listWorkspaceAssociations(workspaceId: string, since?: string) {
    const a = c.crmAssociations
    const rows = await this.db
      .select()
      .from(a)
      .where(
        and(
          eq(a.workspaceId, workspaceId),
          isNull(a.deletedAt),
          ...(since ? [gte(a.createdAt, since)] : []),
        ),
      )
      .orderBy(asc(a.createdAt), sql`${a.id} collate "C"`)
    return rows.map(associationFromRow)
  }

  async listAssociations(workspaceId: string, ref: { type: string; id: string }) {
    const a = c.crmAssociations
    const rows = await this.db
      .select()
      .from(a)
      .where(
        and(
          eq(a.workspaceId, workspaceId),
          isNull(a.deletedAt),
          or(
            and(eq(a.fromType, ref.type), eq(a.fromId, ref.id)),
            and(eq(a.toType, ref.type), eq(a.toId, ref.id)),
          ),
        ),
      )
      .orderBy(asc(a.createdAt), sql`${a.id} collate "C"`)
    return rows.map(associationFromRow)
  }

  private async livePair(association: CrmAssociation) {
    const a = c.crmAssociations
    const [row] = await this.db
      .select()
      .from(a)
      .where(
        and(
          eq(a.workspaceId, association.workspaceId),
          isNull(a.deletedAt),
          or(
            and(
              eq(a.fromType, association.fromType),
              eq(a.fromId, association.fromId),
              eq(a.toType, association.toType),
              eq(a.toId, association.toId),
            ),
            and(
              eq(a.fromType, association.toType),
              eq(a.fromId, association.toId),
              eq(a.toType, association.fromType),
              eq(a.toId, association.fromId),
            ),
          ),
        ),
      )
      .limit(1)
    return row ? associationFromRow(row) : undefined
  }

  async insertAssociation(association: CrmAssociation, audit: readonly CrmAuditEvent[]) {
    const existing = await this.livePair(association)
    if (existing) return { association: existing, created: false }
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(c.crmAssociations).values(association)
        await insertCrmAudit(tx, audit)
      })
      return { association, created: true }
    } catch (error) {
      if (pgErrorCode(error) !== UNIQUE_VIOLATION) throw error
      return { association: (await this.livePair(association))!, created: false }
    }
  }

  async getAssociation(workspaceId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(c.crmAssociations)
      .where(and(eq(c.crmAssociations.workspaceId, workspaceId), eq(c.crmAssociations.id, id)))
    return row ? associationFromRow(row) : undefined
  }

  async deleteAssociation(
    workspaceId: string,
    id: string,
    at: string,
    audit: readonly CrmAuditEvent[],
  ) {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(c.crmAssociations)
        .set({ deletedAt: at })
        .where(
          and(
            eq(c.crmAssociations.workspaceId, workspaceId),
            eq(c.crmAssociations.id, id),
            isNull(c.crmAssociations.deletedAt),
          ),
        )
        .returning({ id: c.crmAssociations.id })
      if (rows.length) await insertCrmAudit(tx, audit)
      return rows.length > 0
    })
  }

  async appendAudit(events: readonly CrmAuditEvent[]) {
    await insertCrmAudit(this.db, events)
  }

  async listAudit(workspaceId: string, query: CrmAuditQuery) {
    const e = c.crmAuditEvents
    if (!query.refs.length) return { items: [], nextCursor: null }
    const cursor = query.cursor ? decodeCrmCursor(query.cursor) : undefined
    const rows = await this.db
      .select()
      .from(e)
      .where(
        and(
          eq(e.workspaceId, workspaceId),
          or(
            ...query.refs.map((ref) =>
              and(eq(e.objectType, ref.objectType), eq(e.objectId, ref.objectId)),
            ),
          ),
          cursor
            ? sql`(${e.at} < ${String(cursor.v)}::timestamptz or (${e.at} = ${String(cursor.v)}::timestamptz and ${e.id} collate "C" < ${cursor.id} collate "C"))`
            : undefined,
        ),
      )
      .orderBy(desc(e.at), sql`${e.id} collate "C" desc`)
      .limit(query.limit + 1)
    const items = rows.slice(0, query.limit).map(auditFromRow)
    const last = items[items.length - 1]
    return {
      items,
      nextCursor:
        rows.length > query.limit && last ? encodeCrmCursor({ v: last.at, id: last.id }) : null,
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Memory (local demo and tests). Mirrors the PostgreSQL semantics, including sort order.

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryCrmStore implements CrmStore {
  private readonly records = new Map<string, CrmRecord>()
  private readonly pipelines = new Map<string, CrmPipeline>()
  private readonly stages = new Map<string, CrmStage>()
  private readonly properties = new Map<string, CrmPropertyDefinition>()
  private readonly tags = new Map<string, CrmTag>()
  private readonly associations = new Map<string, CrmAssociation>()
  private readonly audit: CrmAuditEvent[] = []
  private readonly idempotency = new Map<string, string>()

  private key(workspaceId: string, type: string, id: string) {
    return `${workspaceId}\u0000${type}\u0000${id}`
  }

  async getRecord(workspaceId: string, type: CrmObjectType, id: string) {
    const record = this.records.get(this.key(workspaceId, type, id))
    return record ? clone(record) : undefined
  }

  async getRecords(workspaceId: string, type: CrmObjectType, ids: readonly string[]) {
    return ids
      .map((id) => this.records.get(this.key(workspaceId, type, id)))
      .filter((record): record is CrmRecord => Boolean(record))
      .map(clone)
  }

  private associated(type: string, id: string, other: { type: string; id: string }) {
    for (const a of this.associations.values())
      if (
        !a.deletedAt &&
        ((a.fromType === type &&
          a.fromId === id &&
          a.toType === other.type &&
          a.toId === other.id) ||
          (a.toType === type &&
            a.toId === id &&
            a.fromType === other.type &&
            a.fromId === other.id))
      )
        return true
    return false
  }

  async listRecords(workspaceId: string, type: CrmObjectType, query: CrmListQuery) {
    const q = query.q?.trim().toLowerCase()
    const sign = query.direction === 'desc' ? -1 : 1
    const cursor = query.cursor ? decodeCrmCursor(query.cursor) : undefined
    const matches = [...this.records.values()]
      .filter((record) => record.workspaceId === workspaceId && record.objectType === type)
      .filter((record) => (query.deleted === 'only' ? record.deletedAt : !record.deletedAt))
      .filter(
        (record) =>
          !query.updatedSince || Date.parse(record.updatedAt) >= Date.parse(query.updatedSince),
      )
      .filter((record) =>
        query.ownerUserId === undefined ? true : record.ownerUserId === query.ownerUserId,
      )
      .filter(
        (record) =>
          query.ownerUserIds === undefined ||
          (record.ownerUserId !== null && query.ownerUserIds.includes(record.ownerUserId)),
      )
      .filter((record) => {
        if (!q) return true
        const fields = [crmDisplayName(record)]
        if (record.objectType === 'contact') fields.push(record.email ?? '', record.phone ?? '')
        if (record.objectType === 'company') fields.push(record.domain ?? '', record.phone ?? '')
        return fields.some((field) => field.toLowerCase().includes(q))
      })
      .filter((record) => {
        if (query.phoneDigits === undefined) return true
        const digits = query.phoneDigits.replace(/\D/g, '')
        if (type !== 'contact' || digits.length < 10 || digits.length > 16 ||
            record.objectType !== 'contact' || !record.phone) return false
        const candidate = record.phone.replace(/\D/g, '')
        return candidate === digits ||
          (candidate.length === 11 && digits.length === 11 &&
            /^[78]/.test(candidate) && /^[78]/.test(digits) &&
            candidate.slice(1) === digits.slice(1))
      })
      .filter((record) => !query.tagId || record.tagIds.includes(query.tagId))
      .filter(
        (record) =>
          record.objectType !== 'deal' ||
          ((!query.pipelineId || record.pipelineId === query.pipelineId) &&
            (!query.stageId || record.stageId === query.stageId)),
      )
      .filter(
        (record) =>
          record.objectType !== 'contact' ||
          !query.primaryCompanyId ||
          record.primaryCompanyId === query.primaryCompanyId,
      )
      .filter(
        (record) => !query.associatedWith || this.associated(type, record.id, query.associatedWith),
      )
      .sort(
        (a, b) =>
          sign *
          (compare(crmSortValue(a, query.sort), crmSortValue(b, query.sort)) ||
            compareIds(a.id, b.id)),
      )
      .filter((record) => {
        if (!cursor) return true
        const order =
          compare(crmSortValue(record, query.sort), cursor.v) || compareIds(record.id, cursor.id)
        return sign * order > 0
      })
    const items = matches.slice(0, query.limit).map(clone)
    const last = items[items.length - 1]
    return {
      items,
      nextCursor:
        matches.length > query.limit && last
          ? encodeCrmCursor({ v: crmSortValue(last, query.sort), id: last.id })
          : null,
    }
  }

  async insertRecord(
    record: CrmRecord,
    audit: readonly CrmAuditEvent[],
    idempotency?: CrmIdempotency,
  ): Promise<CrmInsertResult> {
    if (idempotency) {
      const key = this.key(record.workspaceId, idempotency.scope, idempotency.key)
      const existingId = this.idempotency.get(key)
      if (existingId) {
        const existing = await this.getRecord(record.workspaceId, record.objectType, existingId)
        if (existing) return { kind: 'replay', record: existing }
      }
      this.idempotency.set(key, record.id)
    }
    this.records.set(this.key(record.workspaceId, record.objectType, record.id), clone(record))
    this.audit.push(...audit.map(clone))
    return { kind: 'ok', record: clone(record) }
  }

  async updateRecord(next: CrmRecord, expectedVersion: number, audit: readonly CrmAuditEvent[]) {
    const key = this.key(next.workspaceId, next.objectType, next.id)
    const current = this.records.get(key)
    if (!current) return { kind: 'missing' } as const
    if (current.version !== expectedVersion)
      return { kind: 'conflict', current: clone(current) } as const
    const stored = { ...clone(next), createdAt: current.createdAt, createdBy: current.createdBy }
    this.records.set(key, stored)
    this.audit.push(...audit.map(clone))
    return { kind: 'ok', record: clone(stored) } as const
  }

  async dealTotals(
    workspaceId: string,
    options: { currency: string; ownerUserIds?: readonly string[] },
  ) {
    const out = new Map<string, CrmDealTotal>()
    for (const r of this.records.values()) {
      if (r.workspaceId !== workspaceId || r.objectType !== 'deal' || r.deletedAt) continue
      if (options.ownerUserIds && !(r.ownerUserId && options.ownerUserIds.includes(r.ownerUserId)))
        continue
      const key = `${r.ownerUserId ?? ''}\0${r.stageId}`
      const row = out.get(key) ?? {
        ownerUserId: r.ownerUserId,
        stageId: r.stageId,
        count: 0,
        amountMinor: 0,
      }
      row.count += 1
      if (r.amountMinor !== null && r.currency === options.currency)
        row.amountMinor += r.amountMinor
      out.set(key, row)
    }
    return [...out.values()]
  }

  async dealPeriodTotals(
    workspaceId: string,
    options: { from: string; to: string; currency: string; ownerUserIds?: readonly string[] },
  ) {
    const from = Date.parse(options.from)
    const to = Date.parse(options.to)
    const inside = (iso: string | null) => {
      const at = iso ? Date.parse(iso) : NaN
      return at >= from && at < to
    }
    const out = new Map<string, CrmDealPeriodTotal>()
    for (const r of this.records.values()) {
      if (r.workspaceId !== workspaceId || r.objectType !== 'deal' || r.deletedAt) continue
      if (options.ownerUserIds && !(r.ownerUserId && options.ownerUserIds.includes(r.ownerUserId)))
        continue
      const created = inside(r.createdAt)
      const closed = inside(r.closedAt)
      if (!created && !closed) continue
      const key = `${r.ownerUserId ?? ''}\0${r.stageId}`
      const row = out.get(key) ?? {
        ownerUserId: r.ownerUserId,
        stageId: r.stageId,
        created: 0,
        closed: 0,
        closedAmountMinor: 0,
        closedAmountUnknown: 0,
        cycleDaysSum: 0,
        cycleCount: 0,
      }
      if (created) row.created += 1
      if (closed) {
        row.closed += 1
        if (r.amountMinor !== null && r.currency === options.currency)
          row.closedAmountMinor += r.amountMinor
        else row.closedAmountUnknown += 1
        const days = (Date.parse(r.closedAt!) - Date.parse(r.createdAt)) / 86_400_000
        if (days >= 0) {
          row.cycleDaysSum += days
          row.cycleCount += 1
        }
      }
      out.set(key, row)
    }
    return [...out.values()]
  }

  async dealLostReasons(
    workspaceId: string,
    options: { from: string; to: string; ownerUserIds?: readonly string[] },
  ) {
    const from = Date.parse(options.from)
    const to = Date.parse(options.to)
    const out = new Map<string, { stageId: string; lostReason: string | null; count: number }>()
    for (const r of this.records.values()) {
      if (r.workspaceId !== workspaceId || r.objectType !== 'deal' || r.deletedAt) continue
      if (options.ownerUserIds && !(r.ownerUserId && options.ownerUserIds.includes(r.ownerUserId)))
        continue
      const at = r.closedAt ? Date.parse(r.closedAt) : NaN
      if (!(at >= from && at < to)) continue
      const reason = r.lostReason?.trim() || null
      const key = `${r.stageId}\0${reason ?? ''}`
      const row = out.get(key) ?? { stageId: r.stageId, lostReason: reason, count: 0 }
      row.count += 1
      out.set(key, row)
    }
    return [...out.values()]
  }

  async countDealsInStage(workspaceId: string, stageId: string) {
    return [...this.records.values()].filter(
      (r) => r.workspaceId === workspaceId && r.objectType === 'deal' && r.stageId === stageId,
    ).length
  }

  async countDealsInPipeline(workspaceId: string, pipelineId: string) {
    return [...this.records.values()].filter(
      (r) =>
        r.workspaceId === workspaceId &&
        r.objectType === 'deal' &&
        r.pipelineId === pipelineId &&
        !r.deletedAt,
    ).length
  }

  async listPipelines(workspaceId: string) {
    return [...this.pipelines.values()]
      .filter((p) => p.workspaceId === workspaceId)
      .sort((a, b) => a.position - b.position || compareIds(a.id, b.id))
      .map(clone)
  }

  async listStages(workspaceId: string, pipelineId?: string) {
    return [...this.stages.values()]
      .filter((s) => s.workspaceId === workspaceId && (!pipelineId || s.pipelineId === pipelineId))
      .sort(
        (a, b) =>
          compareIds(a.pipelineId, b.pipelineId) ||
          a.position - b.position ||
          compareIds(a.id, b.id),
      )
      .map(clone)
  }

  private clearDefault(workspaceId: string, exceptId: string) {
    for (const p of this.pipelines.values())
      if (p.workspaceId === workspaceId && p.id !== exceptId && p.isDefault) p.isDefault = false
  }

  async insertPipeline(
    pipeline: CrmPipeline,
    stages: readonly CrmStage[],
    audit: readonly CrmAuditEvent[],
  ) {
    if (pipeline.isDefault) this.clearDefault(pipeline.workspaceId, pipeline.id)
    this.pipelines.set(pipeline.id, clone(pipeline))
    for (const stage of stages) this.stages.set(stage.id, clone(stage))
    this.audit.push(...audit.map(clone))
  }

  async updatePipeline(pipeline: CrmPipeline, audit: readonly CrmAuditEvent[]) {
    const current = this.pipelines.get(pipeline.id)
    if (!current || current.workspaceId !== pipeline.workspaceId) return
    if (pipeline.isDefault) this.clearDefault(pipeline.workspaceId, pipeline.id)
    this.pipelines.set(pipeline.id, { ...clone(pipeline), createdAt: current.createdAt })
    this.audit.push(...audit.map(clone))
  }

  async insertStage(stage: CrmStage, audit: readonly CrmAuditEvent[]) {
    this.stages.set(stage.id, clone(stage))
    this.audit.push(...audit.map(clone))
  }

  async updateStages(stages: readonly CrmStage[], audit: readonly CrmAuditEvent[]) {
    for (const stage of stages) {
      const current = this.stages.get(stage.id)
      if (current && current.workspaceId === stage.workspaceId)
        this.stages.set(stage.id, {
          ...clone(stage),
          pipelineId: current.pipelineId,
          createdAt: current.createdAt,
        })
    }
    this.audit.push(...audit.map(clone))
  }

  async deleteStage(workspaceId: string, stageId: string, audit: readonly CrmAuditEvent[]) {
    if (this.stages.get(stageId)?.workspaceId === workspaceId) this.stages.delete(stageId)
    this.audit.push(...audit.map(clone))
  }

  async listProperties(workspaceId: string, objectType?: string) {
    return [...this.properties.values()]
      .filter((p) => p.workspaceId === workspaceId && (!objectType || p.objectType === objectType))
      .sort(
        (a, b) =>
          compareIds(a.objectType, b.objectType) ||
          a.position - b.position ||
          compareIds(a.id, b.id),
      )
      .map(clone)
  }

  async insertProperty(definition: CrmPropertyDefinition, audit: readonly CrmAuditEvent[]) {
    for (const p of this.properties.values())
      if (
        p.workspaceId === definition.workspaceId &&
        p.objectType === definition.objectType &&
        p.key === definition.key
      )
        return false
    this.properties.set(definition.id, clone(definition))
    this.audit.push(...audit.map(clone))
    return true
  }

  async updateProperty(definition: CrmPropertyDefinition, audit: readonly CrmAuditEvent[]) {
    const current = this.properties.get(definition.id)
    if (!current || current.workspaceId !== definition.workspaceId) return
    this.properties.set(definition.id, {
      ...clone(definition),
      objectType: current.objectType,
      key: current.key,
      type: current.type,
      createdAt: current.createdAt,
    })
    this.audit.push(...audit.map(clone))
  }

  async listTags(workspaceId: string) {
    return [...this.tags.values()]
      .filter((t) => t.workspaceId === workspaceId)
      .sort((a, b) => compareIds(a.name.toLowerCase(), b.name.toLowerCase()))
      .map(clone)
  }

  async insertTag(tag: CrmTag, audit: readonly CrmAuditEvent[]) {
    for (const t of this.tags.values())
      if (t.workspaceId === tag.workspaceId && t.name.toLowerCase() === tag.name.toLowerCase())
        return clone(t)
    this.tags.set(tag.id, clone(tag))
    this.audit.push(...audit.map(clone))
    return clone(tag)
  }

  async listWorkspaceAssociations(workspaceId: string, since?: string) {
    return [...this.associations.values()]
      .filter(
        (a) =>
          a.workspaceId === workspaceId &&
          !a.deletedAt &&
          (!since || Date.parse(a.createdAt) >= Date.parse(since)),
      )
      .sort((a, b) => compareIds(a.createdAt, b.createdAt) || compareIds(a.id, b.id))
      .map(clone)
  }

  async listAssociations(workspaceId: string, ref: { type: string; id: string }) {
    return [...this.associations.values()]
      .filter(
        (a) =>
          a.workspaceId === workspaceId &&
          !a.deletedAt &&
          ((a.fromType === ref.type && a.fromId === ref.id) ||
            (a.toType === ref.type && a.toId === ref.id)),
      )
      .sort((a, b) => compareIds(a.createdAt, b.createdAt) || compareIds(a.id, b.id))
      .map(clone)
  }

  async insertAssociation(association: CrmAssociation, audit: readonly CrmAuditEvent[]) {
    for (const a of this.associations.values())
      if (
        a.workspaceId === association.workspaceId &&
        !a.deletedAt &&
        ((a.fromType === association.fromType &&
          a.fromId === association.fromId &&
          a.toType === association.toType &&
          a.toId === association.toId) ||
          (a.fromType === association.toType &&
            a.fromId === association.toId &&
            a.toType === association.fromType &&
            a.toId === association.fromId))
      )
        return { association: clone(a), created: false }
    this.associations.set(association.id, clone(association))
    this.audit.push(...audit.map(clone))
    return { association: clone(association), created: true }
  }

  async getAssociation(workspaceId: string, id: string) {
    const a = this.associations.get(id)
    return a && a.workspaceId === workspaceId ? clone(a) : undefined
  }

  async deleteAssociation(
    workspaceId: string,
    id: string,
    at: string,
    audit: readonly CrmAuditEvent[],
  ) {
    const a = this.associations.get(id)
    if (!a || a.workspaceId !== workspaceId || a.deletedAt) return false
    a.deletedAt = at
    this.audit.push(...audit.map(clone))
    return true
  }

  async appendAudit(events: readonly CrmAuditEvent[]) {
    this.audit.push(...events.map(clone))
  }

  async listAudit(workspaceId: string, query: CrmAuditQuery) {
    const cursor = query.cursor ? decodeCrmCursor(query.cursor) : undefined
    const matches = this.audit
      .filter(
        (e) =>
          e.workspaceId === workspaceId &&
          query.refs.some((ref) => ref.objectType === e.objectType && ref.objectId === e.objectId),
      )
      .sort((a, b) => compareIds(b.at, a.at) || compareIds(b.id, a.id))
      .filter(
        (e) =>
          !cursor ||
          e.at < String(cursor.v) ||
          (e.at === String(cursor.v) && compareIds(e.id, cursor.id) < 0),
      )
    const items = matches.slice(0, query.limit).map(clone)
    const last = items[items.length - 1]
    return {
      items,
      nextCursor:
        matches.length > query.limit && last ? encodeCrmCursor({ v: last.at, id: last.id }) : null,
    }
  }
}
