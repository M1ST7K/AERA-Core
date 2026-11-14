import type {
  ChangeOrigin,
  ServiceTopic,
  SlaPolicy,
  SlaTargets,
  TicketChannel,
  TicketEventKind,
  TicketPriority,
  TicketStatus,
  TicketTagsOrigin,
} from '@aera/domain'
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  max,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import {
  serviceSlaPolicies,
  serviceTicketEvents,
  serviceTickets,
  serviceTopicCatalogs,
} from './service-schema'
import type { AeraDatabase } from './store'

export type StoredTicket = {
  id: string
  workspaceId: string
  number: number
  subject: string
  description: string
  status: TicketStatus
  priority: TicketPriority
  channel: TicketChannel
  assigneeUserId: string | null
  contactId: string | null
  companyId: string | null
  sourceFormId: string | null
  tags: string[]
  tagsOrigin: TicketTagsOrigin | null
  topicId: string | null
  slaPolicyId: string | null
  firstResponseDueAt: string | null
  resolutionDueAt: string | null
  firstRespondedAt: string | null
  solvedAt: string | null
  closedAt: string | null
  /** Set while the policy keeps the clock stopped for «Ждём клиента» / «Отложено». */
  slaPausedAt: string | null
  /** Business minutes the clock stood still in earlier pauses; deadlines move by this much. */
  slaPausedMinutes: number
  createdBy: string | null
  createdAt: string
  updatedAt: string
  version: number
}

export type StoredTicketEvent = {
  id: string
  workspaceId: string
  ticketId: string
  kind: TicketEventKind
  actorId: string | null
  origin: ChangeOrigin
  correlationId: string | null
  body: string | null
  data: Record<string, string | number | boolean | null>
  at: string
}

export type TicketSort = 'updated_desc' | 'created_desc' | 'due_asc'

export type TicketListQuery = {
  statuses?: readonly TicketStatus[]
  priorities?: readonly TicketPriority[]
  /** A user id, or 'unassigned'. */
  assignee?: string
  /** Deadline-based filters are evaluated at `now`. */
  sla?: 'breached' | 'at_risk'
  q?: string
  sort: TicketSort
  cursor?: string
  limit: number
  now: string
}

export type TicketPatch = Partial<
  Pick<
    StoredTicket,
    | 'subject'
    | 'status'
    | 'priority'
    | 'assigneeUserId'
    | 'contactId'
    | 'companyId'
    | 'tags'
    | 'tagsOrigin'
    | 'topicId'
    | 'firstResponseDueAt'
    | 'resolutionDueAt'
    | 'firstRespondedAt'
    | 'solvedAt'
    | 'closedAt'
    | 'slaPausedAt'
    | 'slaPausedMinutes'
  >
>

export type PolicyPatch = {
  name?: string
  targets?: SlaTargets
  isDefault?: boolean
  hours?: SlaPolicy['hours']
  pauseOnPending?: boolean
}

export type TicketCounts = { open: number; unassigned: number; breached: number; atRisk: number }

export type TicketUpdateResult =
  | { kind: 'ok'; ticket: StoredTicket }
  | { kind: 'missing' }
  | { kind: 'conflict'; ticket: StoredTicket }

export type PolicyUpdateResult =
  { kind: 'ok'; policy: SlaPolicy } | { kind: 'missing' } | { kind: 'conflict'; policy: SlaPolicy }

export interface ServiceDeskStore {
  /** Assigns the next ticket number. A repeated idempotency key returns the first ticket. */
  createTicket(
    ticket: Omit<StoredTicket, 'number' | 'version'>,
    event: StoredTicketEvent,
    idempotencyKey: string | null,
  ): Promise<{ ticket: StoredTicket; created: boolean }>
  getTicket(workspaceId: string, ticketId: string): Promise<StoredTicket | undefined>
  listTickets(
    workspaceId: string,
    query: TicketListQuery,
  ): Promise<{ items: StoredTicket[]; nextCursor: string | null }>
  /** Applies the patch only at `expectedVersion`; the events are written in the same step. */
  updateTicket(
    workspaceId: string,
    ticketId: string,
    expectedVersion: number,
    patch: TicketPatch,
    events: readonly StoredTicketEvent[],
    at: string,
  ): Promise<TicketUpdateResult>
  listEvents(workspaceId: string, ticketId: string): Promise<StoredTicketEvent[]>
  countTickets(workspaceId: string, now: string): Promise<TicketCounts>
  /** Minutes to first response for tickets created since `since`. */
  firstResponseMinutes(workspaceId: string, since: string): Promise<number[]>
  /** Tickets created since `since`, newest first, at most `limit` (reports). */
  listTicketsCreatedSince(
    workspaceId: string,
    since: string,
    limit: number,
  ): Promise<StoredTicket[]>
  listPolicies(workspaceId: string): Promise<SlaPolicy[]>
  getPolicy(workspaceId: string, policyId: string): Promise<SlaPolicy | undefined>
  /** A new default policy takes the default flag from the previous one. */
  createPolicy(policy: Omit<SlaPolicy, 'version'>): Promise<SlaPolicy>
  updatePolicy(
    workspaceId: string,
    policyId: string,
    expectedVersion: number,
    patch: PolicyPatch,
    at: string,
  ): Promise<PolicyUpdateResult>
  getTopicCatalog(workspaceId: string): Promise<ServiceTopic[] | undefined>
  /** null restores the built-in catalog. */
  setTopicCatalog(
    workspaceId: string,
    topics: readonly ServiceTopic[] | null,
    at: string,
  ): Promise<void>
}

const OPEN_STATUSES: readonly TicketStatus[] = ['new', 'open', 'pending', 'on_hold']
const RISK_SHARE = 0.2

type Cursor = { v: string | null; id: string }

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

/** A malformed cursor restarts from the first page instead of failing. */
export function decodeTicketCursor(raw: string | undefined): Cursor | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>
    if (typeof value.id !== 'string' || (value.v !== null && typeof value.v !== 'string'))
      return undefined
    return { v: value.v, id: value.id }
  } catch {
    return undefined
  }
}

function sortValue(ticket: StoredTicket, sort: TicketSort): string | null {
  if (sort === 'created_desc') return ticket.createdAt
  if (sort === 'due_asc') return ticket.resolutionDueAt
  return ticket.updatedAt
}

const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value === null ? null : iso(value))

// In-memory implementation (demo and unit tests)

/** A pause that began before the deadline freezes that clock (see slaClock in the domain). */
function frozen(ticket: StoredTicket, dueAt: string | null): boolean {
  return (
    ticket.slaPausedAt !== null &&
    dueAt !== null &&
    Date.parse(ticket.slaPausedAt) <= Date.parse(dueAt)
  )
}

function slaBreached(ticket: StoredTicket, now: number): boolean {
  if (!OPEN_STATUSES.includes(ticket.status)) return false
  const first =
    !ticket.firstRespondedAt &&
    ticket.firstResponseDueAt !== null &&
    !frozen(ticket, ticket.firstResponseDueAt) &&
    Date.parse(ticket.firstResponseDueAt) < now
  const resolution =
    ticket.resolutionDueAt !== null &&
    !frozen(ticket, ticket.resolutionDueAt) &&
    Date.parse(ticket.resolutionDueAt) < now
  return first || resolution
}

function clockAtRisk(startedAt: string, dueAt: string | null, now: number): boolean {
  if (dueAt === null) return false
  const due = Date.parse(dueAt)
  const window = due - Date.parse(startedAt)
  return due >= now && window > 0 && (due - now) / window < RISK_SHARE
}

function slaAtRisk(ticket: StoredTicket, now: number): boolean {
  if (!OPEN_STATUSES.includes(ticket.status) || slaBreached(ticket, now)) return false
  if (ticket.slaPausedAt) return false
  return (
    (!ticket.firstRespondedAt && clockAtRisk(ticket.createdAt, ticket.firstResponseDueAt, now)) ||
    clockAtRisk(ticket.createdAt, ticket.resolutionDueAt, now)
  )
}

function compareForSort(a: StoredTicket, b: StoredTicket, sort: TicketSort): number {
  const av = sortValue(a, sort)
  const bv = sortValue(b, sort)
  if (sort === 'due_asc') {
    if (av !== bv) {
      if (av === null) return 1
      if (bv === null) return -1
      return av < bv ? -1 : 1
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  }
  if (av !== bv) return (av ?? '') > (bv ?? '') ? -1 : 1
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0
}

function matchesQuery(ticket: StoredTicket, q: string): boolean {
  const needle = q.trim().toLowerCase()
  const number = needle.replace(/^#/, '')
  return ticket.subject.toLowerCase().includes(needle) || String(ticket.number) === number
}

export class MemoryServiceDeskStore implements ServiceDeskStore {
  private readonly tickets = new Map<string, StoredTicket>()
  private readonly events: StoredTicketEvent[] = []
  private readonly policies = new Map<string, SlaPolicy>()
  private readonly idempotency = new Map<string, string>()
  private readonly catalogs = new Map<string, ServiceTopic[]>()

  async createTicket(
    ticket: Omit<StoredTicket, 'number' | 'version'>,
    event: StoredTicketEvent,
    idempotencyKey: string | null,
  ) {
    const key = idempotencyKey ? `${ticket.workspaceId}:${idempotencyKey}` : null
    const existingId = key ? this.idempotency.get(key) : undefined
    if (existingId) return { ticket: { ...this.tickets.get(existingId)! }, created: false }
    const numbers = [...this.tickets.values()]
      .filter((item) => item.workspaceId === ticket.workspaceId)
      .map((item) => item.number)
    const stored: StoredTicket = {
      ...ticket,
      tags: [...ticket.tags],
      tagsOrigin: ticket.tagsOrigin ?? null,
      topicId: ticket.topicId ?? null,
      number: Math.max(1000, ...numbers) + 1,
      version: 1,
    }
    this.tickets.set(stored.id, stored)
    this.events.push({ ...event })
    if (key) this.idempotency.set(key, stored.id)
    return { ticket: { ...stored, tags: [...stored.tags] }, created: true }
  }

  async getTicket(workspaceId: string, ticketId: string) {
    const ticket = this.tickets.get(ticketId)
    return ticket && ticket.workspaceId === workspaceId
      ? { ...ticket, tags: [...ticket.tags] }
      : undefined
  }

  async listTickets(workspaceId: string, query: TicketListQuery) {
    const now = Date.parse(query.now)
    const cursor = decodeTicketCursor(query.cursor)
    const rows = [...this.tickets.values()]
      .filter((ticket) => ticket.workspaceId === workspaceId)
      .filter((ticket) => !query.statuses?.length || query.statuses.includes(ticket.status))
      .filter((ticket) => !query.priorities?.length || query.priorities.includes(ticket.priority))
      .filter((ticket) =>
        query.assignee === undefined
          ? true
          : query.assignee === 'unassigned'
            ? ticket.assigneeUserId === null
            : ticket.assigneeUserId === query.assignee,
      )
      .filter((ticket) =>
        query.sla === 'breached'
          ? slaBreached(ticket, now)
          : query.sla === 'at_risk'
            ? slaAtRisk(ticket, now)
            : true,
      )
      .filter((ticket) => !query.q || matchesQuery(ticket, query.q))
      .sort((a, b) => compareForSort(a, b, query.sort))
    const start = cursor
      ? rows.findIndex(
          (ticket) =>
            compareForSort(
              ticket,
              { ...ticket, id: cursor.id, ...cursorFields(cursor, query.sort) },
              query.sort,
            ) > 0,
        )
      : 0
    const page = start < 0 ? [] : rows.slice(start, start + query.limit)
    const last = page.at(-1)
    const more = start >= 0 && rows.length > start + query.limit
    return {
      items: page.map((ticket) => ({ ...ticket, tags: [...ticket.tags] })),
      nextCursor:
        more && last ? encodeCursor({ v: sortValue(last, query.sort), id: last.id }) : null,
    }
  }

  async updateTicket(
    workspaceId: string,
    ticketId: string,
    expectedVersion: number,
    patch: TicketPatch,
    events: readonly StoredTicketEvent[],
    at: string,
  ): Promise<TicketUpdateResult> {
    const ticket = this.tickets.get(ticketId)
    if (!ticket || ticket.workspaceId !== workspaceId) return { kind: 'missing' }
    if (ticket.version !== expectedVersion)
      return { kind: 'conflict', ticket: { ...ticket, tags: [...ticket.tags] } }
    const next: StoredTicket = {
      ...ticket,
      ...patch,
      tags: [...(patch.tags ?? ticket.tags)],
      updatedAt: at,
      version: ticket.version + 1,
    }
    this.tickets.set(ticketId, next)
    for (const event of events) this.events.push({ ...event })
    return { kind: 'ok', ticket: { ...next, tags: [...next.tags] } }
  }

  async listEvents(workspaceId: string, ticketId: string) {
    return this.events
      .filter((event) => event.workspaceId === workspaceId && event.ticketId === ticketId)
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((event) => ({ ...event, data: { ...event.data } }))
  }

  async countTickets(workspaceId: string, nowIso: string) {
    const now = Date.parse(nowIso)
    const open = [...this.tickets.values()].filter(
      (ticket) => ticket.workspaceId === workspaceId && OPEN_STATUSES.includes(ticket.status),
    )
    return {
      open: open.length,
      unassigned: open.filter((ticket) => ticket.assigneeUserId === null).length,
      breached: open.filter((ticket) => slaBreached(ticket, now)).length,
      atRisk: open.filter((ticket) => slaAtRisk(ticket, now)).length,
    }
  }

  async firstResponseMinutes(workspaceId: string, since: string) {
    return [...this.tickets.values()]
      .filter(
        (ticket) =>
          ticket.workspaceId === workspaceId &&
          ticket.createdAt >= since &&
          ticket.firstRespondedAt !== null,
      )
      .map((ticket) =>
        Math.round((Date.parse(ticket.firstRespondedAt!) - Date.parse(ticket.createdAt)) / 60_000),
      )
  }

  async listTicketsCreatedSince(workspaceId: string, since: string, limit: number) {
    return [...this.tickets.values()]
      .filter((ticket) => ticket.workspaceId === workspaceId && ticket.createdAt >= since)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((ticket) => ({ ...ticket, tags: [...ticket.tags] }))
  }

  async listPolicies(workspaceId: string) {
    return [...this.policies.values()]
      .filter((policy) => policy.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((policy) => structuredClone(policy))
  }

  async getPolicy(workspaceId: string, policyId: string) {
    const policy = this.policies.get(policyId)
    return policy && policy.workspaceId === workspaceId ? structuredClone(policy) : undefined
  }

  async createPolicy(policy: Omit<SlaPolicy, 'version'>) {
    if (policy.isDefault) this.clearDefault(policy.workspaceId)
    const stored = { ...structuredClone(policy), version: 1 }
    this.policies.set(stored.id, stored)
    return structuredClone(stored)
  }

  async updatePolicy(
    workspaceId: string,
    policyId: string,
    expectedVersion: number,
    patch: PolicyPatch,
    at: string,
  ): Promise<PolicyUpdateResult> {
    const policy = this.policies.get(policyId)
    if (!policy || policy.workspaceId !== workspaceId) return { kind: 'missing' }
    if (policy.version !== expectedVersion)
      return { kind: 'conflict', policy: structuredClone(policy) }
    if (patch.isDefault) this.clearDefault(workspaceId)
    const next: SlaPolicy = {
      ...policy,
      ...structuredClone(patch),
      updatedAt: at,
      version: policy.version + 1,
    }
    this.policies.set(policyId, next)
    return { kind: 'ok', policy: structuredClone(next) }
  }

  async getTopicCatalog(workspaceId: string) {
    const topics = this.catalogs.get(workspaceId)
    return topics ? structuredClone(topics) : undefined
  }

  async setTopicCatalog(workspaceId: string, topics: readonly ServiceTopic[] | null, _at: string) {
    if (topics === null) this.catalogs.delete(workspaceId)
    else this.catalogs.set(workspaceId, structuredClone([...topics]))
  }

  private clearDefault(workspaceId: string) {
    for (const item of this.policies.values())
      if (item.workspaceId === workspaceId) item.isDefault = false
  }
}

function cursorFields(cursor: Cursor, sort: TicketSort): Partial<StoredTicket> {
  if (sort === 'created_desc') return { createdAt: cursor.v ?? '' }
  if (sort === 'due_asc') return { resolutionDueAt: cursor.v }
  return { updatedAt: cursor.v ?? '' }
}

// PostgreSQL implementation

type TicketRow = typeof serviceTickets.$inferSelect
type EventRow = typeof serviceTicketEvents.$inferSelect
type PolicyRow = typeof serviceSlaPolicies.$inferSelect

function toTicket(row: TicketRow): StoredTicket {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    number: row.number,
    subject: row.subject,
    description: row.description,
    status: row.status as TicketStatus,
    priority: row.priority as TicketPriority,
    channel: row.channel as TicketChannel,
    assigneeUserId: row.assigneeUserId,
    contactId: row.contactId,
    companyId: row.companyId,
    sourceFormId: row.sourceFormId,
    tags: [...row.tags],
    tagsOrigin: row.tagsOrigin ?? null,
    topicId: row.topicId ?? null,
    slaPolicyId: row.slaPolicyId,
    firstResponseDueAt: isoOrNull(row.firstResponseDueAt),
    resolutionDueAt: isoOrNull(row.resolutionDueAt),
    firstRespondedAt: isoOrNull(row.firstRespondedAt),
    solvedAt: isoOrNull(row.solvedAt),
    closedAt: isoOrNull(row.closedAt),
    slaPausedAt: isoOrNull(row.slaPausedAt),
    slaPausedMinutes: row.slaPausedMinutes,
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    version: row.version,
  }
}

function toEvent(row: EventRow): StoredTicketEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ticketId: row.ticketId,
    kind: row.kind as TicketEventKind,
    actorId: row.actorId,
    origin: row.origin as ChangeOrigin,
    correlationId: row.correlationId,
    body: row.body,
    data: { ...row.data },
    at: iso(row.at),
  }
}

function toPolicy(row: PolicyRow): SlaPolicy {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    isDefault: row.isDefault,
    targets: structuredClone(row.targets),
    hours: row.businessHours ? structuredClone(row.businessHours) : null,
    pauseOnPending: row.pauseOnPending,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    version: row.version,
  }
}

/** The domain calls the schedule `hours`; the column is `business_hours`. */
function policyColumns<T extends { hours?: SlaPolicy['hours'] }>(value: T) {
  const { hours, ...rest } = value
  return { ...rest, ...(hours !== undefined ? { businessHours: hours } : {}) }
}

const t = serviceTickets
const openStatus = inArray(t.status, [...OPEN_STATUSES])

function runningSql(due: typeof t.resolutionDueAt): SQL {
  return sql`(${t.slaPausedAt} is null or ${t.slaPausedAt} > ${due})`
}

function breachedSql(now: string): SQL {
  return and(
    openStatus,
    or(
      and(
        isNull(t.firstRespondedAt),
        sql`${t.firstResponseDueAt} < ${now}::timestamptz`,
        runningSql(t.firstResponseDueAt),
      ),
      and(sql`${t.resolutionDueAt} < ${now}::timestamptz`, runningSql(t.resolutionDueAt)),
    ),
  )!
}

function riskSql(due: typeof t.resolutionDueAt, now: string): SQL {
  return sql`(${due} >= ${now}::timestamptz and ${due} > ${t.createdAt} and extract(epoch from (${due} - ${now}::timestamptz)) < ${RISK_SHARE} * extract(epoch from (${due} - ${t.createdAt})))`
}

function atRiskSql(now: string): SQL {
  return and(
    openStatus,
    sql`not (${breachedSql(now)})`,
    isNull(t.slaPausedAt),
    or(
      and(isNull(t.firstRespondedAt), riskSql(t.firstResponseDueAt, now)),
      riskSql(t.resolutionDueAt, now),
    ),
  )!
}

function afterCursor(cursor: Cursor, sort: TicketSort): SQL {
  if (sort === 'due_asc') {
    if (cursor.v === null) return and(isNull(t.resolutionDueAt), sql`${t.id} > ${cursor.id}`)!
    return or(
      isNull(t.resolutionDueAt),
      sql`(${t.resolutionDueAt}, ${t.id}) > (${cursor.v}::timestamptz, ${cursor.id})`,
    )!
  }
  const column = sort === 'created_desc' ? t.createdAt : t.updatedAt
  return sql`(${column}, ${t.id}) < (${cursor.v}::timestamptz, ${cursor.id})`
}

function orderFor(sort: TicketSort) {
  if (sort === 'due_asc') return [sql`${t.resolutionDueAt} asc nulls last`, asc(t.id)]
  const column = sort === 'created_desc' ? t.createdAt : t.updatedAt
  return [desc(column), desc(t.id)]
}

function isUniqueViolation(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export class DrizzleServiceDeskStore implements ServiceDeskStore {
  constructor(private readonly db: AeraDatabase) {}

  async createTicket(
    ticket: Omit<StoredTicket, 'number' | 'version'>,
    event: StoredTicketEvent,
    idempotencyKey: string | null,
  ) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (idempotencyKey) {
        const [existing] = await this.db
          .select()
          .from(t)
          .where(and(eq(t.workspaceId, ticket.workspaceId), eq(t.idempotencyKey, idempotencyKey)))
        if (existing) return { ticket: toTicket(existing), created: false }
      }
      try {
        const row = await this.db.transaction(async (tx) => {
          const [top] = await tx
            .select({ value: max(t.number) })
            .from(t)
            .where(eq(t.workspaceId, ticket.workspaceId))
          const [inserted] = await tx
            .insert(t)
            .values({
              ...ticket,
              number: Math.max(1000, Number(top?.value ?? 0)) + 1,
              idempotencyKey,
              version: 1,
            })
            .returning()
          await tx.insert(serviceTicketEvents).values(event)
          return inserted!
        })
        return { ticket: toTicket(row), created: true }
      } catch (error) {
        // A concurrent create took the number or the idempotency key: read again and retry.
        if (!isUniqueViolation(error)) throw error
      }
    }
    throw new Error('Ticket number allocation did not converge')
  }

  async getTicket(workspaceId: string, ticketId: string) {
    const [row] = await this.db
      .select()
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.id, ticketId)))
    return row ? toTicket(row) : undefined
  }

  async listTickets(workspaceId: string, query: TicketListQuery) {
    const cursor = decodeTicketCursor(query.cursor)
    const q = query.q?.trim()
    const number = q ? Number(q.replace(/^#/, '')) : Number.NaN
    const where = and(
      eq(t.workspaceId, workspaceId),
      query.statuses?.length ? inArray(t.status, [...query.statuses]) : undefined,
      query.priorities?.length ? inArray(t.priority, [...query.priorities]) : undefined,
      query.assignee === undefined
        ? undefined
        : query.assignee === 'unassigned'
          ? isNull(t.assigneeUserId)
          : eq(t.assigneeUserId, query.assignee),
      query.sla === 'breached'
        ? breachedSql(query.now)
        : query.sla === 'at_risk'
          ? atRiskSql(query.now)
          : undefined,
      q
        ? or(
            sql`position(lower(${q}) in lower(${t.subject})) > 0`,
            Number.isInteger(number) ? eq(t.number, number) : undefined,
          )
        : undefined,
      cursor ? afterCursor(cursor, query.sort) : undefined,
    )
    const rows = await this.db
      .select()
      .from(t)
      .where(where)
      .orderBy(...orderFor(query.sort))
      .limit(query.limit + 1)
    const items = rows.slice(0, query.limit).map(toTicket)
    const last = items.at(-1)
    return {
      items,
      nextCursor:
        rows.length > query.limit && last
          ? encodeCursor({ v: sortValue(last, query.sort), id: last.id })
          : null,
    }
  }

  async updateTicket(
    workspaceId: string,
    ticketId: string,
    expectedVersion: number,
    patch: TicketPatch,
    events: readonly StoredTicketEvent[],
    at: string,
  ): Promise<TicketUpdateResult> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(t)
        .set({ ...patch, updatedAt: at, version: sql`${t.version} + 1` })
        .where(
          and(eq(t.workspaceId, workspaceId), eq(t.id, ticketId), eq(t.version, expectedVersion)),
        )
        .returning()
      if (!row) {
        const current = await this.getTicketIn(tx, workspaceId, ticketId)
        return current ? { kind: 'conflict', ticket: current } : { kind: 'missing' }
      }
      if (events.length) await tx.insert(serviceTicketEvents).values([...events])
      return { kind: 'ok', ticket: toTicket(row) }
    })
  }

  private async getTicketIn(db: AeraDatabase, workspaceId: string, ticketId: string) {
    const [row] = await db
      .select()
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.id, ticketId)))
    return row ? toTicket(row) : undefined
  }

  async listEvents(workspaceId: string, ticketId: string) {
    const rows = await this.db
      .select()
      .from(serviceTicketEvents)
      .where(
        and(
          eq(serviceTicketEvents.workspaceId, workspaceId),
          eq(serviceTicketEvents.ticketId, ticketId),
        ),
      )
      .orderBy(asc(serviceTicketEvents.at), asc(serviceTicketEvents.seq))
    return rows.map(toEvent)
  }

  async countTickets(workspaceId: string, now: string) {
    const [row] = await this.db
      .select({
        open: sql<number>`count(*) filter (where ${openStatus})`,
        unassigned: sql<number>`count(*) filter (where ${and(openStatus, isNull(t.assigneeUserId))})`,
        breached: sql<number>`count(*) filter (where ${breachedSql(now)})`,
        atRisk: sql<number>`count(*) filter (where ${atRiskSql(now)})`,
      })
      .from(t)
      .where(eq(t.workspaceId, workspaceId))
    return {
      open: Number(row?.open ?? 0),
      unassigned: Number(row?.unassigned ?? 0),
      breached: Number(row?.breached ?? 0),
      atRisk: Number(row?.atRisk ?? 0),
    }
  }

  async firstResponseMinutes(workspaceId: string, since: string) {
    const rows = await this.db
      .select({ createdAt: t.createdAt, firstRespondedAt: t.firstRespondedAt })
      .from(t)
      .where(
        and(eq(t.workspaceId, workspaceId), gte(t.createdAt, since), isNotNull(t.firstRespondedAt)),
      )
    return rows.map((row) =>
      Math.round(
        (Date.parse(iso(row.firstRespondedAt!)) - Date.parse(iso(row.createdAt))) / 60_000,
      ),
    )
  }

  async listTicketsCreatedSince(workspaceId: string, since: string, limit: number) {
    const rows = await this.db
      .select()
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), gte(t.createdAt, since)))
      .orderBy(desc(t.createdAt))
      .limit(limit)
    return rows.map(toTicket)
  }

  async listPolicies(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(serviceSlaPolicies)
      .where(eq(serviceSlaPolicies.workspaceId, workspaceId))
      .orderBy(asc(serviceSlaPolicies.createdAt), asc(serviceSlaPolicies.id))
    return rows.map(toPolicy)
  }

  async getPolicy(workspaceId: string, policyId: string) {
    const [row] = await this.db
      .select()
      .from(serviceSlaPolicies)
      .where(
        and(eq(serviceSlaPolicies.workspaceId, workspaceId), eq(serviceSlaPolicies.id, policyId)),
      )
    return row ? toPolicy(row) : undefined
  }

  async createPolicy(policy: Omit<SlaPolicy, 'version'>) {
    return this.db.transaction(async (tx) => {
      if (policy.isDefault) await this.clearDefault(tx, policy.workspaceId)
      const [row] = await tx
        .insert(serviceSlaPolicies)
        .values({ ...policyColumns(policy), version: 1 })
        .returning()
      return toPolicy(row!)
    })
  }

  async updatePolicy(
    workspaceId: string,
    policyId: string,
    expectedVersion: number,
    patch: PolicyPatch,
    at: string,
  ): Promise<PolicyUpdateResult> {
    return this.db.transaction(async (tx) => {
      const scope = and(
        eq(serviceSlaPolicies.workspaceId, workspaceId),
        eq(serviceSlaPolicies.id, policyId),
      )
      const [current] = await tx.select().from(serviceSlaPolicies).where(scope)
      if (!current) return { kind: 'missing' } as const
      if (current.version !== expectedVersion)
        return { kind: 'conflict', policy: toPolicy(current) } as const
      if (patch.isDefault) await this.clearDefault(tx, workspaceId)
      const [row] = await tx
        .update(serviceSlaPolicies)
        .set({ ...policyColumns(patch), updatedAt: at, version: current.version + 1 })
        .where(and(scope, eq(serviceSlaPolicies.version, expectedVersion)))
        .returning()
      if (!row) return { kind: 'conflict', policy: toPolicy(current) } as const
      return { kind: 'ok', policy: toPolicy(row) } as const
    })
  }

  async getTopicCatalog(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(serviceTopicCatalogs)
      .where(eq(serviceTopicCatalogs.workspaceId, workspaceId))
      .limit(1)
    return row ? structuredClone(row.topics) : undefined
  }

  async setTopicCatalog(workspaceId: string, topics: readonly ServiceTopic[] | null, at: string) {
    if (topics === null) {
      await this.db
        .delete(serviceTopicCatalogs)
        .where(eq(serviceTopicCatalogs.workspaceId, workspaceId))
      return
    }
    const payload = structuredClone([...topics])
    await this.db
      .insert(serviceTopicCatalogs)
      .values({ workspaceId, topics: payload, updatedAt: at })
      .onConflictDoUpdate({
        target: serviceTopicCatalogs.workspaceId,
        set: { topics: payload, updatedAt: at },
      })
  }

  private async clearDefault(db: AeraDatabase, workspaceId: string) {
    await db
      .update(serviceSlaPolicies)
      .set({ isDefault: false })
      .where(
        and(
          eq(serviceSlaPolicies.workspaceId, workspaceId),
          eq(serviceSlaPolicies.isDefault, true),
        ),
      )
  }
}
