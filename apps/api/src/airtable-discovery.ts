import { randomBytes, timingSafeEqual } from 'node:crypto'
import { safeGetJson } from '@aera/connector-rest'

export type AirtableBase = { id: string; name: string }
export type AirtableTable = { id: string; name: string }
export const AIRTABLE_SELECTION_TTL_MS = 10 * 60_000
export const AIRTABLE_BASE_ID = /^app[A-Za-z0-9]{14}$/
export const AIRTABLE_TABLE_ID = /^tbl[A-Za-z0-9]{14}$/
const MAX_SELECTIONS = 128
const MAX_BASES = 200
const MAX_TABLES = 200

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
    if (response.status !== 200) throw new Error('AIRTABLE_METADATA_UNAVAILABLE')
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
  if (response.status !== 200) throw new Error('AIRTABLE_METADATA_UNAVAILABLE')
  const tables = parseItems(object(response.body)?.tables, AIRTABLE_TABLE_ID, MAX_TABLES)
  if (!tables) throw new Error('AIRTABLE_METADATA_INVALID')
  return tables
}

type PendingAirtableGrant = {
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

  create(grant: Omit<PendingAirtableGrant, 'tables' | 'expiresAt' | 'reservedBy'>, now: Date) {
    this.prune(now)
    if (this.items.size >= MAX_SELECTIONS) throw new Error('AIRTABLE_SELECTION_CAPACITY')
    const selectionId = randomBytes(24).toString('base64url')
    const expiresAt = now.getTime() + AIRTABLE_SELECTION_TTL_MS
    this.items.set(selectionId, { ...grant, tables: {}, expiresAt })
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
    return item
  }

  commit(id: string, userId: string) {
    const item = this.items.get(id)
    if (!item?.reservedBy || !sameUser(item.reservedBy, userId)) return false
    this.items.delete(id)
    return true
  }

  release(id: string, userId: string) {
    const item = this.items.get(id)
    if (!item?.reservedBy || !sameUser(item.reservedBy, userId)) return false
    delete item.reservedBy
    return true
  }
}
