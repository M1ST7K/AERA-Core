import { and, count, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm'
import type {
  CommerceObject,
  CommerceObjectOf,
  CommerceObjectType,
  CustomerSubscription,
  Invoice,
  CommercePayment,
  Product,
  Quote,
} from '@aera/domain'
import {
  commerceCounters,
  commerceObjectIdempotency,
  commerceObjects,
} from './commerce-book-schema'
import type { AeraDatabase } from './store'

export type CommerceAuditOrigin = 'user' | 'workflow' | 'integration' | 'system' | 'ai'

/** One row of the shared CRM audit log, written in the same transaction as the change. */
export type CommerceAuditEvent = {
  id: string
  workspaceId: string
  at: string
  actorId: string | null
  origin: CommerceAuditOrigin
  correlationId: string | null
  action: string
  objectType: CommerceObjectType
  objectId: string
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

/**
 * The searchable columns of a commerce object. Both stores filter and sort only on these, so the
 * memory store (demo, tests) and PostgreSQL return the same rows in the same order.
 */
export type CommerceIndex = {
  status: string
  currency: string | null
  number: number | null
  search: string
  /** Day the object belongs to: issue/receipt/start date, else the creation day. */
  docDate: string
  /** Due date, quote validity or next invoice date. */
  dueDate: string | null
  totalMinor: number | null
  dealId: string | null
  companyId: string | null
  contactId: string | null
  parentId: string | null
  createdAt: string
  updatedAt: string
}

const lower = (...parts: Array<string | null | undefined | number>) =>
  parts
    .filter((part) => part !== null && part !== undefined && part !== '')
    .join(' ')
    .toLowerCase()

export function commerceIndex(type: CommerceObjectType, object: CommerceObject): CommerceIndex {
  const base = { createdAt: object.createdAt, updatedAt: object.updatedAt }
  const day = object.createdAt.slice(0, 10)
  switch (type) {
    case 'product': {
      const p = object as Product
      return {
        ...base,
        status: p.archived ? 'archived' : 'active',
        currency: null,
        number: null,
        search: lower(p.name, p.sku, p.description),
        docDate: day,
        dueDate: null,
        totalMinor: null,
        dealId: null,
        companyId: null,
        contactId: null,
        parentId: null,
      }
    }
    case 'quote':
    case 'invoice': {
      const d = object as Quote | Invoice
      return {
        ...base,
        status: d.status,
        currency: d.currency,
        number: d.number,
        search: lower(d.number, d.buyer.name, d.buyer.email, d.buyer.taxId),
        docDate: d.issueDate ?? day,
        dueDate: 'validUntil' in d ? d.validUntil : d.dueDate,
        totalMinor: d.totals.totalMinor,
        dealId: d.dealId,
        companyId: d.companyId,
        contactId: d.contactId,
        parentId: 'quoteId' in d ? (d.subscriptionId ?? d.quoteId) : null,
      }
    }
    case 'payment': {
      const p = object as CommercePayment
      return {
        ...base,
        status: p.voidedAt ? 'void' : p.kind,
        currency: p.currency,
        number: null,
        search: lower(p.reference),
        docDate: p.receivedAt.slice(0, 10),
        dueDate: null,
        totalMinor: p.amountMinor,
        dealId: null,
        companyId: null,
        contactId: null,
        parentId: p.invoiceId,
      }
    }
    case 'subscription': {
      const s = object as CustomerSubscription
      return {
        ...base,
        status: s.status,
        currency: s.currency,
        number: null,
        search: lower(s.buyer.name, s.buyer.email, s.buyer.taxId),
        docDate: s.startDate,
        dueDate: s.nextInvoiceDate,
        totalMinor: s.totals.totalMinor,
        dealId: s.dealId,
        companyId: s.companyId,
        contactId: s.contactId,
        parentId: null,
      }
    }
  }
}

export const COMMERCE_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'docDate',
  'dueDate',
  'number',
  'totalMinor',
] as const
export type CommerceSortField = (typeof COMMERCE_SORT_FIELDS)[number]

export type CommerceListQuery = {
  statusIn?: readonly string[]
  currency?: string
  /** Lower-case substring of the search column. */
  q?: string
  dealId?: string
  companyId?: string
  contactId?: string
  parentId?: string
  /** Inclusive `docDate` range, `YYYY-MM-DD`. */
  from?: string
  to?: string
  /** `dueDate` strictly before this day (overdue invoices, expired quotes). */
  dueBefore?: string
  sort: { field: CommerceSortField; direction: 'asc' | 'desc' }
  offset: number
  limit: number
}

export type CommerceIdempotentResult = { requestHash: string; status: number; body: unknown }

export interface CommerceBookTx {
  get<T extends CommerceObjectType>(type: T, id: string): Promise<CommerceObjectOf<T> | undefined>
  insert<T extends CommerceObjectType>(type: T, object: CommerceObjectOf<T>): Promise<void>
  /** Writes when the stored version equals `expectedVersion`; false means a concurrent change. */
  update<T extends CommerceObjectType>(
    type: T,
    object: CommerceObjectOf<T>,
    expectedVersion: number,
  ): Promise<boolean>
  /** Next document number for the workspace; numbers never repeat. */
  nextNumber(kind: 'quote' | 'invoice'): Promise<number>
  listPayments(invoiceId: string): Promise<CommercePayment[]>
  audit(event: Omit<CommerceAuditEvent, 'workspaceId'>): Promise<void>
  getIdempotent(actorId: string, key: string): Promise<CommerceIdempotentResult | undefined>
  putIdempotent(
    actorId: string,
    key: string,
    result: CommerceIdempotentResult,
    at: string,
  ): Promise<void>
}

export interface CommerceBookStore {
  list<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
    query: CommerceListQuery,
  ): Promise<{ items: CommerceObjectOf<T>[]; total: number }>
  get<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
    id: string,
  ): Promise<CommerceObjectOf<T> | undefined>
  /** Every object of a type in the workspace, unpaged; for the summary. */
  all<T extends CommerceObjectType>(workspaceId: string, type: T): Promise<CommerceObjectOf<T>[]>
  history(workspaceId: string, type: CommerceObjectType, id: string): Promise<CommerceAuditEvent[]>
  /** Runs `fn` atomically for one workspace: all its writes land, or none do. */
  transact<R>(workspaceId: string, fn: (tx: CommerceBookTx) => Promise<R>): Promise<R>
}

export function matchesCommerceQuery(index: CommerceIndex, query: CommerceListQuery): boolean {
  if (query.statusIn && !query.statusIn.includes(index.status)) return false
  if (query.currency && index.currency !== query.currency) return false
  if (query.q && !index.search.includes(query.q)) return false
  if (query.dealId && index.dealId !== query.dealId) return false
  if (query.companyId && index.companyId !== query.companyId) return false
  if (query.contactId && index.contactId !== query.contactId) return false
  if (query.parentId && index.parentId !== query.parentId) return false
  if (query.from && index.docDate < query.from) return false
  if (query.to && index.docDate > query.to) return false
  if (query.dueBefore && !(index.dueDate !== null && index.dueDate < query.dueBefore)) return false
  return true
}

/** Nulls last in both directions, ties broken by id so pages never overlap. */
export function compareCommerce(
  a: { index: CommerceIndex; id: string },
  b: { index: CommerceIndex; id: string },
  sort: CommerceListQuery['sort'],
): number {
  const x = a.index[sort.field]
  const y = b.index[sort.field]
  if (x === null && y !== null) return 1
  if (y === null && x !== null) return -1
  const sign = sort.direction === 'asc' ? 1 : -1
  if (x !== null && y !== null && x !== y) return (x < y ? -1 : 1) * sign
  return a.id < b.id ? -1 * sign : a.id > b.id ? sign : 0
}

type Bucket = {
  objects: Record<CommerceObjectType, Map<string, CommerceObject>>
  counters: { quote: number; invoice: number }
  audit: CommerceAuditEvent[]
  idempotency: Map<string, CommerceIdempotentResult>
}

const emptyBucket = (): Bucket => ({
  objects: {
    product: new Map(),
    quote: new Map(),
    invoice: new Map(),
    payment: new Map(),
    subscription: new Map(),
  },
  counters: { quote: 0, invoice: 0 },
  audit: [],
  idempotency: new Map(),
})

/** Demo/test store with the same semantics as the PostgreSQL one (see the parity test). */
export class MemoryCommerceBookStore implements CommerceBookStore {
  private readonly buckets = new Map<string, Bucket>()
  private readonly locks = new Map<string, Promise<unknown>>()

  private bucket(workspaceId: string): Bucket {
    let bucket = this.buckets.get(workspaceId)
    if (!bucket) {
      bucket = emptyBucket()
      this.buckets.set(workspaceId, bucket)
    }
    return bucket
  }

  async list<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
    query: CommerceListQuery,
  ): Promise<{ items: CommerceObjectOf<T>[]; total: number }> {
    const rows = [...this.bucket(workspaceId).objects[type].values()]
      .map((object) => ({ object, id: object.id, index: commerceIndex(type, object) }))
      .filter((row) => matchesCommerceQuery(row.index, query))
      .sort((a, b) => compareCommerce(a, b, query.sort))
    return {
      total: rows.length,
      items: rows
        .slice(query.offset, query.offset + query.limit)
        .map((row) => structuredClone(row.object) as CommerceObjectOf<T>),
    }
  }

  async get<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
    id: string,
  ): Promise<CommerceObjectOf<T> | undefined> {
    const found = this.bucket(workspaceId).objects[type].get(id)
    return found ? (structuredClone(found) as CommerceObjectOf<T>) : undefined
  }

  async all<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
  ): Promise<CommerceObjectOf<T>[]> {
    return [...this.bucket(workspaceId).objects[type].values()].map(
      (object) => structuredClone(object) as CommerceObjectOf<T>,
    )
  }

  async history(
    workspaceId: string,
    type: CommerceObjectType,
    id: string,
  ): Promise<CommerceAuditEvent[]> {
    return this.bucket(workspaceId)
      .audit.filter((event) => event.objectType === type && event.objectId === id)
      .map((event) => structuredClone(event))
  }

  async transact<R>(workspaceId: string, fn: (tx: CommerceBookTx) => Promise<R>): Promise<R> {
    const previous = this.locks.get(workspaceId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => this.run(workspaceId, fn))
    this.locks.set(workspaceId, run)
    return run
  }

  private async run<R>(workspaceId: string, fn: (tx: CommerceBookTx) => Promise<R>): Promise<R> {
    const live = this.bucket(workspaceId)
    // Work on a copy and swap it in on success, so a failed call leaves nothing behind.
    const draft: Bucket = {
      objects: {
        product: new Map(live.objects.product),
        quote: new Map(live.objects.quote),
        invoice: new Map(live.objects.invoice),
        payment: new Map(live.objects.payment),
        subscription: new Map(live.objects.subscription),
      },
      counters: { ...live.counters },
      audit: [...live.audit],
      idempotency: new Map(live.idempotency),
    }
    const tx: CommerceBookTx = {
      get: async (type, id) => {
        const found = draft.objects[type].get(id)
        return found ? (structuredClone(found) as never) : undefined
      },
      insert: async (type, object) => {
        if (draft.objects[type].has(object.id)) throw new Error('COMMERCE_DUPLICATE_ID')
        draft.objects[type].set(object.id, structuredClone(object))
      },
      update: async (type, object, expectedVersion) => {
        const current = draft.objects[type].get(object.id)
        if (!current || current.version !== expectedVersion) return false
        draft.objects[type].set(object.id, structuredClone(object))
        return true
      },
      nextNumber: async (kind) => ++draft.counters[kind],
      listPayments: async (invoiceId) =>
        [...draft.objects.payment.values()]
          .filter((payment) => (payment as CommercePayment).invoiceId === invoiceId)
          .map((payment) => structuredClone(payment) as CommercePayment),
      audit: async (event) => {
        draft.audit.push(structuredClone({ ...event, workspaceId }))
      },
      getIdempotent: async (actorId, key) => draft.idempotency.get(`${actorId}\u0000${key}`),
      putIdempotent: async (actorId, key, result) => {
        draft.idempotency.set(`${actorId}\u0000${key}`, structuredClone(result))
      },
    }
    const result = await fn(tx)
    this.buckets.set(workspaceId, draft)
    return result
  }
}

const columnFor = {
  createdAt: commerceObjects.createdAt,
  updatedAt: commerceObjects.updatedAt,
  docDate: commerceObjects.docDate,
  dueDate: commerceObjects.dueDate,
  number: commerceObjects.number,
  totalMinor: commerceObjects.totalMinor,
} as const

function rowFor(workspaceId: string, type: CommerceObjectType, object: CommerceObject) {
  return {
    workspaceId,
    objectType: type,
    id: object.id,
    version: object.version,
    data: object,
    ...commerceIndex(type, object),
  }
}

type AuditRow = {
  id: string
  workspace_id: string
  at: string | Date
  actor_id: string | null
  origin: CommerceAuditOrigin
  correlation_id: string | null
  action: string
  object_type: CommerceObjectType
  object_id: string
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

/** Rows of `db.execute` across the PGlite and postgres-js drivers. */
function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

/** PostgreSQL commerce store; every write of one call runs in one transaction. */
export class DrizzleCommerceBookStore implements CommerceBookStore {
  constructor(private readonly db: AeraDatabase) {}

  private where(workspaceId: string, type: CommerceObjectType, query?: CommerceListQuery) {
    const t = commerceObjects
    const parts = [eq(t.workspaceId, workspaceId), eq(t.objectType, type)]
    if (!query) return and(...parts)
    if (query.statusIn) parts.push(inArray(t.status, [...query.statusIn]))
    if (query.currency) parts.push(eq(t.currency, query.currency))
    if (query.q) parts.push(sql`position(${query.q} in ${t.search}) > 0`)
    if (query.dealId) parts.push(eq(t.dealId, query.dealId))
    if (query.companyId) parts.push(eq(t.companyId, query.companyId))
    if (query.contactId) parts.push(eq(t.contactId, query.contactId))
    if (query.parentId) parts.push(eq(t.parentId, query.parentId))
    if (query.from) parts.push(gte(t.docDate, query.from))
    if (query.to) parts.push(lte(t.docDate, query.to))
    if (query.dueBefore) parts.push(lt(t.dueDate, query.dueBefore))
    return and(...parts)
  }

  async list<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
    query: CommerceListQuery,
  ): Promise<{ items: CommerceObjectOf<T>[]; total: number }> {
    const where = this.where(workspaceId, type, query)
    const column = columnFor[query.sort.field]
    const direction = query.sort.direction === 'asc' ? sql`asc` : sql`desc`
    const rows = await this.db
      .select({ data: commerceObjects.data })
      .from(commerceObjects)
      .where(where)
      .orderBy(
        sql`${column} ${direction} nulls last`,
        sql`${commerceObjects.id} collate "C" ${direction}`,
      )
      .offset(query.offset)
      .limit(query.limit)
    const [total] = await this.db.select({ value: count() }).from(commerceObjects).where(where)
    return {
      items: rows.map((row) => row.data as CommerceObjectOf<T>),
      total: Number(total?.value ?? 0),
    }
  }

  async get<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
    id: string,
  ): Promise<CommerceObjectOf<T> | undefined> {
    const [row] = await this.db
      .select({ data: commerceObjects.data })
      .from(commerceObjects)
      .where(and(this.where(workspaceId, type), eq(commerceObjects.id, id)))
      .limit(1)
    return row?.data as CommerceObjectOf<T> | undefined
  }

  async all<T extends CommerceObjectType>(
    workspaceId: string,
    type: T,
  ): Promise<CommerceObjectOf<T>[]> {
    const rows = await this.db
      .select({ data: commerceObjects.data })
      .from(commerceObjects)
      .where(this.where(workspaceId, type))
    return rows.map((row) => row.data as CommerceObjectOf<T>)
  }

  async history(
    workspaceId: string,
    type: CommerceObjectType,
    id: string,
  ): Promise<CommerceAuditEvent[]> {
    const result = await this.db.execute(sql`
      select * from crm_audit_events
      where workspace_id = ${workspaceId} and object_type = ${type} and object_id = ${id}
      order by at asc`)
    return rowsOf<AuditRow>(result).map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      at: new Date(row.at).toISOString(),
      actorId: row.actor_id,
      origin: row.origin,
      correlationId: row.correlation_id,
      action: row.action,
      objectType: row.object_type,
      objectId: row.object_id,
      before: row.before,
      after: row.after,
    }))
  }

  async transact<R>(workspaceId: string, fn: (tx: CommerceBookTx) => Promise<R>): Promise<R> {
    return this.db.transaction(async (db) => {
      const where = (type: CommerceObjectType, id: string) =>
        and(
          eq(commerceObjects.workspaceId, workspaceId),
          eq(commerceObjects.objectType, type),
          eq(commerceObjects.id, id),
        )
      const tx: CommerceBookTx = {
        get: async (type, id) => {
          // Row lock: two calls touching the same object queue instead of racing.
          const [row] = await db
            .select({ data: commerceObjects.data })
            .from(commerceObjects)
            .where(where(type, id))
            .for('update')
            .limit(1)
          return row?.data as never
        },
        insert: async (type, object) => {
          await db.insert(commerceObjects).values(rowFor(workspaceId, type, object))
        },
        update: async (type, object, expectedVersion) => {
          const {
            workspaceId: _ws,
            objectType: _type,
            id: _id,
            ...values
          } = rowFor(workspaceId, type, object)
          const updated = await db
            .update(commerceObjects)
            .set(values)
            .where(and(where(type, object.id), eq(commerceObjects.version, expectedVersion)))
            .returning({ id: commerceObjects.id })
          return updated.length > 0
        },
        nextNumber: async (kind) => {
          const [row] = await db
            .insert(commerceCounters)
            .values({ workspaceId, kind, value: 1 })
            .onConflictDoUpdate({
              target: [commerceCounters.workspaceId, commerceCounters.kind],
              set: { value: sql`${commerceCounters.value} + 1` },
            })
            .returning({ value: commerceCounters.value })
          return row!.value
        },
        listPayments: async (invoiceId) => {
          const rows = await db
            .select({ data: commerceObjects.data })
            .from(commerceObjects)
            .where(
              and(
                eq(commerceObjects.workspaceId, workspaceId),
                eq(commerceObjects.objectType, 'payment'),
                eq(commerceObjects.parentId, invoiceId),
              ),
            )
          return rows.map((row) => row.data as CommercePayment)
        },
        audit: async (event) => {
          await db.execute(sql`
            insert into crm_audit_events
              (id, workspace_id, at, actor_id, origin, correlation_id, action, object_type,
               object_id, before, after)
            values (${event.id}, ${workspaceId}, ${event.at}, ${event.actorId}, ${event.origin},
              ${event.correlationId}, ${event.action}, ${event.objectType}, ${event.objectId},
              ${event.before === null ? null : JSON.stringify(event.before)}::jsonb,
              ${event.after === null ? null : JSON.stringify(event.after)}::jsonb)`)
        },
        getIdempotent: async (actorId, key) => {
          // Serialize even the first request, before an idempotency row exists. The lock must
          // precede any document lock so a concurrent retry observes the committed response.
          const lockKey = JSON.stringify(['commerce-idempotency', workspaceId, actorId, key])
          await db.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          const [row] = await db
            .select()
            .from(commerceObjectIdempotency)
            .where(
              and(
                eq(commerceObjectIdempotency.workspaceId, workspaceId),
                eq(commerceObjectIdempotency.actorId, actorId),
                eq(commerceObjectIdempotency.key, key),
              ),
            )
            .limit(1)
          return row
            ? { requestHash: row.requestHash, status: row.status, body: row.body }
            : undefined
        },
        putIdempotent: async (actorId, key, result, at) => {
          await db
            .insert(commerceObjectIdempotency)
            .values({ workspaceId, actorId, key, ...result, createdAt: at })
        },
      }
      return fn(tx)
    })
  }
}
