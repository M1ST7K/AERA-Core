import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { safeGetJson } from '@aera/connector-rest'

export type AirtableBase = { id: string; name: string }
export type AirtableField = { id: string; name: string; type: string }
export type AirtableTable = {
  id: string
  name: string
  fields?: AirtableField[]
  primaryFieldId?: string
}
export const AIRTABLE_FIELD_ID = /^fld[A-Za-z0-9]{14}$/
export const AIRTABLE_SELECTION_TTL_MS = 10 * 60_000
export const AIRTABLE_BASE_ID = /^app[A-Za-z0-9]{14}$/
export const AIRTABLE_TABLE_ID = /^tbl[A-Za-z0-9]{14}$/
const MAX_SELECTIONS = 128
// Airtable's supported base schema can contain 1000 tables with 500 fields each.
// Rejecting the 201st table / 301st field is an artificial importer failure.
const MAX_BASES = 1_500
const MAX_TABLES = 1_000
const MAX_FIELDS_PER_TABLE = 500

/** Machine-readable metadata status, without provider text, payload or token. */
export class AirtableMetadataHttpError extends Error {
  constructor(readonly status: number) {
    super('AIRTABLE_METADATA_UNAVAILABLE')
    this.name = 'AirtableMetadataHttpError'
  }
}

type MetadataContext = {
  accessToken: string
  policy: Parameters<typeof safeGetJson>[0]['policy']
  transport?: typeof safeGetJson
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseItems(raw: unknown, idPattern: RegExp, max: number): AirtableBase[] | null {
  if (!Array.isArray(raw) || raw.length > max) return null
  const result: AirtableBase[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const entry = object(item)
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      !idPattern.test(entry.id) ||
      typeof entry.name !== 'string' ||
      !entry.name.trim() ||
      entry.name.length > 180
    )
      return null
    if (seen.has(entry.id)) return null
    seen.add(entry.id)
    result.push({ id: entry.id, name: entry.name })
  }
  return result
}

/**
 * Server-only Airtable metadata discovery. The only origins contacted are fixed allowlisted
 * Airtable API endpoints. The browser never receives the access token.
 */
export async function listAirtableBases(context: MetadataContext): Promise<AirtableBase[]> {
  const request = context.transport ?? safeGetJson
  const bases: AirtableBase[] = []
  const seen = new Set<string>()
  const offsets = new Set<string>()
  let offset: string | undefined
  do {
    const url = new URL('https://api.airtable.com/v0/meta/bases')
    if (offset) url.searchParams.set('offset', offset)
    const response = await request({
      url,
      policy: context.policy,
      headers: { authorization: `Bearer ${context.accessToken}`, accept: 'application/json' },
      timeoutMs: 15_000,
    })
    if (response.status !== 200) throw new AirtableMetadataHttpError(response.status)
    const payload = object(response.body)
    const page = parseItems(payload?.bases, AIRTABLE_BASE_ID, MAX_BASES)
    if (!page) throw new Error('AIRTABLE_METADATA_INVALID')
    for (const base of page) {
      if (seen.has(base.id)) throw new Error('AIRTABLE_METADATA_INVALID')
      bases.push(base)
      seen.add(base.id)
      if (bases.length > MAX_BASES) throw new Error('AIRTABLE_METADATA_LIMIT')
    }
    const next = payload?.offset
    if (next === undefined || next === null) break
    if (typeof next !== 'string' || !next || next.length > 256 || offsets.has(next)) {
      throw new Error('AIRTABLE_METADATA_INVALID')
    }
    offsets.add(next)
    if (offsets.size > 20) throw new Error('AIRTABLE_METADATA_LIMIT')
    offset = next
  } while (offset)
  return bases
}

function parseAirtableFields(raw: unknown): AirtableField[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_FIELDS_PER_TABLE) return null
  const used = new Set<string>()
  const fields: AirtableField[] = []
  for (const field of raw) {
    const item = object(field)
    if (
      !item ||
      typeof item.id !== 'string' ||
      !AIRTABLE_FIELD_ID.test(item.id) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.length > 180 ||
      typeof item.type !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(item.type) ||
      used.has(item.id)
    )
      return null
    used.add(item.id)
    fields.push({ id: item.id, name: item.name, type: item.type })
  }
  return fields
}

/** Grant-scoped field choices, verified against metadata from the same OAuth selection.
 * A client-supplied field ID alone is not an authorization to read or map a column. */
export function airtableFieldMappingAuthorized(
  table: AirtableTable | undefined,
  entity: string,
  amountField?: string,
  statusField?: string,
): boolean {
  if (!table) return false
  if (amountField && entity !== 'opportunity' && entity !== 'order') return false
  if (statusField && !['opportunity', 'order', 'lead', 'booking', 'external_task'].includes(entity))
    return false
  if (amountField && statusField && amountField === statusField) return false
  const field = (id: string | undefined, allowed: readonly string[]) =>
    !id ||
    (AIRTABLE_FIELD_ID.test(id) &&
      !!table.fields?.some((column) => column.id === id && allowed.includes(column.type)))
  return (
    field(amountField, ['currency', 'number']) &&
    field(statusField, ['singleSelect', 'singleLineText'])
  )
}

/** Airtable's server-declared primary field is the table's natural display label.
 * Only select a scalar, already authorized column; never infer a customer name from raw text. */
export function airtablePrimaryLabelField(table: AirtableTable | undefined): string | undefined {
  const primary = table?.primaryFieldId
  if (!primary || !AIRTABLE_FIELD_ID.test(primary)) return undefined
  return table.fields?.some(
    (field) => field.id === primary && ['singleLineText', 'autoNumber'].includes(field.type),
  )
    ? primary
    : undefined
}

export async function listAirtableTables(
  context: MetadataContext,
  baseId: string,
): Promise<AirtableTable[]> {
  if (!AIRTABLE_BASE_ID.test(baseId)) throw new Error('AIRTABLE_BASE_INVALID')
  const request = context.transport ?? safeGetJson
  const response = await request({
    url: new URL(`https://api.airtable.com/v0/meta/bases/${baseId}/tables`),
    policy: context.policy,
    headers: { authorization: `Bearer ${context.accessToken}`, accept: 'application/json' },
    timeoutMs: 15_000,
  })
  if (response.status !== 200) throw new AirtableMetadataHttpError(response.status)
  const rawTables = object(response.body)?.tables
  const tables = parseItems(rawTables, AIRTABLE_TABLE_ID, MAX_TABLES)
  if (!tables) throw new Error('AIRTABLE_METADATA_INVALID')
  return tables.map((table, i) => {
    const schema = object((rawTables as unknown[])[i])
    const rawFields = schema?.fields
    if (rawFields === undefined) return table
    const fields = parseAirtableFields(rawFields)
    if (!fields) throw new Error('AIRTABLE_METADATA_INVALID')
    // Metadata from the same OAuth-authorized base/table determines the primary label.
    // Inconsistent or unsupported types remain unlabelled instead of guessing fields.
    const primary = schema?.primaryFieldId
    return {
      ...table,
      fields,
      ...(typeof primary === 'string' && AIRTABLE_FIELD_ID.test(primary)
        ? { primaryFieldId: primary }
        : {}),
    }
  })
}

export type PendingAirtableGrant = {
  /** One token family per verified consent, including a no-success selection retry. */
  sharedOauthGrantId: string
  /** One per-consent per-base throttle, carried across all 20-row chunks and retries. */
  paceProbe: (baseId: string) => Promise<void>
  workspaceId: string
  userId: string
  reconnectId?: string
  attemptId?: string
  credentials: Record<string, string>
  grantedScopes: string[]
  bases: AirtableBase[]
  tables: Record<string, AirtableTable[]>
  expiresAt: number
  reservedBy?: string
  reservationKey?: string
}

function sameUser(left: string, right: string) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Ephemeral, bounded user-bound OAuth grant; only opaque ids and metadata leave the API. */
export class PendingAirtableSelections {
  private readonly items = new Map<string, PendingAirtableGrant>()

  private prune(now: Date) {
    for (const [key, item] of this.items)
      if (item.expiresAt <= now.getTime()) this.items.delete(key)
  }

  create(
    grant: Omit<
      PendingAirtableGrant,
      'tables' | 'expiresAt' | 'reservedBy' | 'reservationKey' | 'sharedOauthGrantId' | 'paceProbe'
    >,
    now: Date,
  ) {
    this.prune(now)
    if (this.items.size >= MAX_SELECTIONS) throw new Error('AIRTABLE_SELECTION_CAPACITY')
    const selectionId = randomBytes(24).toString('base64url')
    const expiresAt = now.getTime() + AIRTABLE_SELECTION_TTL_MS
    this.items.set(selectionId, {
      ...grant,
      sharedOauthGrantId: 'ag_' + randomUUID(),
      paceProbe: createAirtableBatchPacer(),
      tables: {},
      expiresAt,
    })
    return { selectionId, expiresAt: new Date(expiresAt).toISOString() }
  }

  peek(id: string, userId: string, now: Date): PendingAirtableGrant | null {
    this.prune(now)
    const item = this.items.get(id)
    return item && sameUser(item.userId, userId) ? item : null
  }

  rememberTables(id: string, userId: string, baseId: string, tables: AirtableTable[], now: Date) {
    const item = this.peek(id, userId, now)
    if (!item || item.reservedBy || !item.bases.some((base) => base.id === baseId)) return false
    item.tables[baseId] = tables
    return true
  }

  reserve(id: string, userId: string, baseId: string, tableId: string, now: Date) {
    const item = this.peek(id, userId, now)
    if (
      !item ||
      item.reservedBy ||
      !item.bases.some((base) => base.id === baseId) ||
      !item.tables[baseId]?.some((table) => table.id === tableId)
    )
      return null
    item.reservedBy = userId
    item.reservationKey = randomBytes(24).toString('base64url')
    return item
  }

  /**
   * Atomically reserve a bounded set of tables already fetched under this user's OAuth grant.
   * A stale, foreign, unlisted or repeated table invalidates the whole selection.
   */
  reserveBatch(
    id: string,
    userId: string,
    tables: readonly { baseId: string; tableId: string }[],
    now: Date,
  ) {
    const item = this.peek(id, userId, now)
    if (!item || item.reservedBy || tables.length < 1 || tables.length > 20) return null
    const seen = new Set<string>()
    for (const { baseId, tableId } of tables) {
      const key = `${baseId}:${tableId}`
      if (
        seen.has(key) ||
        !item.bases.some((base) => base.id === baseId) ||
        !item.tables[baseId]?.some((table) => table.id === tableId)
      )
        return null
      seen.add(key)
    }
    item.reservedBy = userId
    item.reservationKey = randomBytes(24).toString('base64url')
    return item
  }

  commit(id: string, userId: string, reservationKey?: string) {
    const item = this.items.get(id)
    if (!item?.reservedBy || !sameUser(item.reservedBy, userId) ||
      (reservationKey !== undefined && item.reservationKey !== reservationKey)) return false
    this.items.delete(id)
    return true
  }

  /**
   * One OAuth consent may activate hundreds of tables in bounded chunks. Treat
   * ten minutes as an *inactivity* window, not a deadline from the callback:
   * only a newly activated source may renew the owner-bound selection. Failed,
   * duplicate, foreign or idle requests cannot prolong the credential grant.
   */
  release(id: string, userId: string, connectedAt?: Date, reservationKey?: string) {
    const item = this.items.get(id)
    if (!item?.reservedBy || !sameUser(item.reservedBy, userId) ||
      (reservationKey !== undefined && item.reservationKey !== reservationKey)) return false
    if (connectedAt && Number.isFinite(connectedAt.getTime()))
      item.expiresAt = Math.max(item.expiresAt, connectedAt.getTime() + AIRTABLE_SELECTION_TTL_MS)
    delete item.reservedBy
    delete item.reservationKey
    return true
  }
}

/**
 * Airtable limits list-record reads to 5 requests/second per base; exceeding it
 * can deny subsequent reads for 30 seconds. One multi-table selection must not
 * itself burst into that lockout. Keep a modest 300ms spacing between the starts
 * of first-page probes for the same base. Distinct bases never share a clock.
 *
 * This is a connection-attempt-local bound, not a claim to throttle other
 * clients/processes or to defeat a provider monthly billing cap. Provider 429s
 * still propagate as honest SOURCE_RATE_LIMITED failures.
 */
export function createAirtableBatchPacer(
  clock: () => number = Date.now,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
): (baseId: string) => Promise<void> {
  const nextByBase = new Map<string, number>()
  const intervalMs = 300
  return async (baseId) => {
    const at = clock()
    const previousNext = nextByBase.get(baseId)
    if (previousNext !== undefined && previousNext > at) await sleep(previousNext - at)
    nextByBase.set(baseId, clock() + intervalMs)
  }
}
