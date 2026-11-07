import { randomBytes, timingSafeEqual } from 'node:crypto'
import { safeGetJson } from '@aera/connector-rest'

export type YandexMetricaCounter = { id: string; name: string; site: string | null }
export const YANDEX_METRICA_SELECTION_TTL_MS = 10 * 60_000
const MAX_PENDING = 128
const MAX_COUNTERS = 200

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

/** Fixed Yandex host and endpoint, OAuth token sent only in the request header. */
export async function listYandexMetricaCounters(
  context: MetadataContext,
): Promise<YandexMetricaCounter[]> {
  const url = new URL('https://api-metrika.yandex.net/management/v1/counters')
  url.searchParams.set('per_page', String(MAX_COUNTERS))
  url.searchParams.set('offset', '1')
  const result = await (context.transport ?? safeGetJson)({
    url,
    policy: context.policy,
    headers: { authorization: `OAuth ${context.accessToken}`, accept: 'application/json' },
    timeoutMs: 15_000,
  })
  if (result.status !== 200) throw new Error('METRICA_COUNTERS_UNAVAILABLE')
  const payload = object(result.body)
  const raw = payload?.['counters']
  if (
    !Array.isArray(raw) ||
    raw.length > MAX_COUNTERS ||
    (typeof payload?.['rows'] === 'number' && payload['rows'] > MAX_COUNTERS)
  )
    throw new Error('METRICA_COUNTERS_INVALID')
  const seen = new Set<string>()
  const counters: YandexMetricaCounter[] = []
  for (const item of raw) {
    const counter = object(item)
    const numericId = counter?.['id']
    const id =
      typeof numericId === 'number' && Number.isSafeInteger(numericId)
        ? String(numericId)
        : typeof numericId === 'string'
          ? numericId
          : ''
    const name = counter?.['name']
    const site = counter?.['site']
    if (
      !/^[1-9][0-9]{0,19}$/.test(id) ||
      seen.has(id) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 180
    )
      throw new Error('METRICA_COUNTERS_INVALID')
    if (site !== undefined && site !== null && (typeof site !== 'string' || site.length > 255))
      throw new Error('METRICA_COUNTERS_INVALID')
    seen.add(id)
    counters.push({
      id,
      name: name.trim(),
      site: typeof site === 'string' && site.trim() ? site : null,
    })
  }
  return counters
}

type MetricaGrant = {
  workspaceId: string
  userId: string
  attemptId?: string
  reconnectId?: string
  credentials: Record<string, string>
  grantedScopes: string[]
  counters: YandexMetricaCounter[]
  expiresAt: number
  reservedBy?: string
}

function sameUser(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Short-lived actor-bound post-consent grant; no credential ever leaves the API. */
export class PendingYandexMetricaSelections {
  private readonly grants = new Map<string, MetricaGrant>()

  private prune(now: Date) {
    for (const [id, grant] of this.grants)
      if (grant.expiresAt <= now.getTime()) this.grants.delete(id)
  }

  create(grant: Omit<MetricaGrant, 'expiresAt' | 'reservedBy'>, now: Date) {
    this.prune(now)
    if (this.grants.size >= MAX_PENDING) throw new Error('METRICA_SELECTION_CAPACITY')
    const selectionId = randomBytes(24).toString('base64url')
    const expiresAt = now.getTime() + YANDEX_METRICA_SELECTION_TTL_MS
    this.grants.set(selectionId, { ...grant, expiresAt })
    return { selectionId, expiresAt: new Date(expiresAt).toISOString() }
  }

  peek(id: string, userId: string, now: Date): MetricaGrant | null {
    this.prune(now)
    const item = this.grants.get(id)
    return item && sameUser(item.userId, userId) ? item : null
  }

  reserve(id: string, userId: string, counterId: string, now: Date): MetricaGrant | null {
    const item = this.peek(id, userId, now)
    if (!item || item.reservedBy || !item.counters.some((counter) => counter.id === counterId))
      return null
    item.reservedBy = userId
    return item
  }

  commit(id: string, userId: string) {
    const item = this.grants.get(id)
    if (!item?.reservedBy || !sameUser(item.reservedBy, userId)) return false
    this.grants.delete(id)
    return true
  }

  release(id: string, userId: string) {
    const item = this.grants.get(id)
    if (!item?.reservedBy || !sameUser(item.reservedBy, userId)) return false
    delete item.reservedBy
    return true
  }
}
