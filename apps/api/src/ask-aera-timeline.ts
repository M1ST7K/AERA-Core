import {
  CANONICAL_TYPES,
  OUTCOME_STATES,
  type CanonicalType,
  type Connection,
} from '@aera/domain'
import type { CanonicalTimelineRow, WorkspaceRepository } from '@aera/ingestion'
import { ASK_SOURCE_LIMIT, askRecordCountDays } from './ask-aera-data-tools'
import { windowFor } from './telegram-text'

const CANONICAL = new Set<string>(CANONICAL_TYPES)
const STATES = new Set<string>(OUTCOME_STATES)
const ID = /^[A-Za-z0-9_-]{1,128}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const SNAPSHOT_MAX_AGE_MS = 60 * 60_000
export const ASK_TIMELINE_PAGE_LIMIT = 50

/** No field selection, free-text search, SQL, provider URLs or arbitrary time range. */
export type AskTimelineArgs = {
  days?: 7 | 30 | 90
  connectionId?: string
  canonicalType?: CanonicalType
  after?: string
  limit?: number
  /** Fixed server-issued clock for stable pagination; not an arbitrary history query. */
  snapshotAt?: string
  beforeOccurredAt?: string
  beforeId?: string
}

export type AskTimelineResult = {
  workspaceId: string
  provenance: 'stored_canonical_records'
  timeBasis: 'occurredAt'
  state: 'unverified' | 'partial'
  reason: 'STORED_RECORDS_ONLY' | 'SOURCE_NOT_FOUND_OR_DISCONNECTED'
  period: { from: string; to: string }
  effectiveDays: number
  snapshotAt: string
  returnedRows: number
  sourceBatchCount: number
  sourceBatchTruncated: boolean
  nextSourceAfter: string | null
  /** A separate cursor over chronological rows within this source batch. */
  nextRowCursor: { beforeOccurredAt: string; beforeId: string } | null
  /** Every row contains only these fixed, low-sensitivity columns. */
  rows: CanonicalTimelineRow[]
  sourceCompletenessVerified: false
  providerTokenPermissionsVerified: false
  rawProviderFieldsAvailable: false
  modelDisclosureAllowed: false
}

export function validAskTimelineArgs(value: unknown): value is AskTimelineArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  const allowed = [
    'days', 'connectionId', 'canonicalType', 'after', 'limit',
    'snapshotAt', 'beforeOccurredAt', 'beforeId',
  ]
  if (entries.length > allowed.length || entries.some(([key]) => !allowed.includes(key)))
    return false
  const v = value as Record<string, unknown>
  if (v['days'] !== undefined && ![7, 30, 90].includes(v['days'] as number)) return false
  if (v['limit'] !== undefined && (
    typeof v['limit'] !== 'number' || !Number.isInteger(v['limit']) ||
    v['limit'] < 1 || v['limit'] > ASK_TIMELINE_PAGE_LIMIT)) return false
  if (v['connectionId'] !== undefined &&
      (typeof v['connectionId'] !== 'string' || !ID.test(v['connectionId']))) return false
  if (v['after'] !== undefined &&
      (typeof v['after'] !== 'string' || !ID.test(v['after']))) return false
  if (v['canonicalType'] !== undefined &&
      (typeof v['canonicalType'] !== 'string' ||
       !CANONICAL.has(v['canonicalType']))) return false
  if (v['connectionId'] !== undefined && v['after'] !== undefined) return false
  const hasBeforeTime = v['beforeOccurredAt'] !== undefined
  const hasBeforeId = v['beforeId'] !== undefined
  const hasSnapshot = v['snapshotAt'] !== undefined
  if (hasBeforeTime !== hasBeforeId || (hasBeforeTime && !hasSnapshot) ||
      (v['after'] !== undefined && hasBeforeTime)) return false
  for (const key of ['snapshotAt', 'beforeOccurredAt']) {
    if (v[key] !== undefined && (
      typeof v[key] !== 'string' || !ISO.test(v[key]) ||
      !Number.isFinite(Date.parse(v[key])))) return false
  }
  if (hasBeforeId && (
    typeof v['beforeId'] !== 'string' ||
    v['beforeId'].length < 1 || v['beforeId'].length > 256 ||
    /[\x00-\x1f\x7f]/.test(v['beforeId']))) return false
  if (hasBeforeTime && hasSnapshot &&
      (v['beforeOccurredAt'] as string) >= (v['snapshotAt'] as string)) return false
  return true
}

export async function askCanonicalTimeline(input: {
  repo: WorkspaceRepository
  at: Date
  args: AskTimelineArgs
}): Promise<AskTimelineResult> {
  if (!validAskTimelineArgs(input.args)) throw new Error('Invalid Ask timeline arguments')
  const now = input.at.getTime()
  const snapshot = input.args.snapshotAt ?? input.at.toISOString()
  const snapshotMs = Date.parse(snapshot)
  if (!Number.isFinite(snapshotMs) ||
      snapshotMs > now || now - snapshotMs > SNAPSHOT_MAX_AGE_MS)
    throw new Error('ASK_TIMELINE_SNAPSHOT_EXPIRED')
  const workspace = await input.repo.getWorkspace()
  const window = windowFor(new Date(snapshotMs), input.args.days ?? 30,
    workspace.entitlements.historyDays)
  const active = (await input.repo.listConnections())
    .filter((connection: Connection) =>
      connection.workspaceId === input.repo.workspaceId &&
      connection.health.status !== 'disconnected')
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const selected = input.args.connectionId
    ? active.filter((source) => source.id === input.args.connectionId)
    : input.args.after
      ? active.filter((source) => source.id > input.args.after!)
      : active
  const sourceBatchTruncated = selected.length > ASK_SOURCE_LIMIT
  const visible = selected.slice(0, ASK_SOURCE_LIMIT)
  const ids = visible.map((source) => source.id)
  const limit = input.args.limit ?? 25
  const page = ids.length
    ? await input.repo.listCanonicalTimeline({
        connectionIds: ids,
        from: window.period.from,
        to: window.period.to,
        limit,
        ...(input.args.canonicalType ? { canonicalType: input.args.canonicalType } : {}),
        ...(input.args.beforeOccurredAt && input.args.beforeId
          ? { beforeOccurredAt: input.args.beforeOccurredAt,
              beforeId: input.args.beforeId }
          : {}),
      })
    : { rows: [], hasMore: false }
  const scope = new Set(ids)
  // Never trust a store adapter's projection to be well-scoped: an error here
  // fails the entire read instead of emitting even one foreign record.
  if (page.rows.length > limit || page.rows.some((row) =>
    !scope.has(row.connectionId) || !CANONICAL.has(row.canonicalType) ||
    (input.args.canonicalType && row.canonicalType !== input.args.canonicalType) ||
    !ISO.test(row.occurredAt) || !ISO.test(row.updatedAt) ||
    !Number.isFinite(Date.parse(row.occurredAt)) ||
    !Number.isFinite(Date.parse(row.updatedAt)) ||
    row.occurredAt < window.period.from || row.occurredAt >= window.period.to ||
    typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 256 ||
    /[\x00-\x1f\x7f]/.test(row.id) ||
    (row.state !== null && !STATES.has(row.state))))
    throw new Error('ASK_TIMELINE_STORE_SCOPE_VIOLATION')
  if (typeof page.hasMore !== 'boolean' ||
      (page.hasMore && page.rows.length === 0))
    throw new Error('ASK_TIMELINE_INVALID_PAGE')
  for (let i = 0; i < page.rows.length; i++) {
    const row = page.rows[i]!
    const previous = page.rows[i - 1]
    if ((previous &&
          (row.occurredAt > previous.occurredAt ||
           (row.occurredAt === previous.occurredAt && row.id >= previous.id))) ||
        (input.args.beforeOccurredAt &&
          (row.occurredAt > input.args.beforeOccurredAt ||
           (row.occurredAt === input.args.beforeOccurredAt &&
            row.id >= input.args.beforeId!))))
      throw new Error('ASK_TIMELINE_INVALID_CURSOR_ORDER')
  }
  // A compromised/misconfigured store must not smuggle extra row fields such as
  // customer name, email, provider payload, raw relations or API credentials.
  const rows: CanonicalTimelineRow[] = page.rows.map((row) => ({
    id: row.id, connectionId: row.connectionId,
    canonicalType: row.canonicalType, state: row.state,
    occurredAt: row.occurredAt, updatedAt: row.updatedAt,
  }))
  const last = rows.at(-1)
  return {
    workspaceId: input.repo.workspaceId,
    provenance: 'stored_canonical_records',
    timeBasis: 'occurredAt',
    state: page.hasMore || sourceBatchTruncated ? 'partial' : 'unverified',
    reason: input.args.connectionId && ids.length === 0
      ? 'SOURCE_NOT_FOUND_OR_DISCONNECTED' : 'STORED_RECORDS_ONLY',
    period: window.period,
    effectiveDays: window.days,
    snapshotAt: snapshot,
    returnedRows: rows.length,
    sourceBatchCount: ids.length,
    sourceBatchTruncated,
    nextSourceAfter: sourceBatchTruncated ? ids[ids.length - 1]! : null,
    nextRowCursor: page.hasMore && last
      ? { beforeOccurredAt: last.occurredAt, beforeId: last.id } : null,
    rows,
    sourceCompletenessVerified: false,
    providerTokenPermissionsVerified: false,
    rawProviderFieldsAvailable: false,
    modelDisclosureAllowed: false,
  }
}


/**
 * Strict first-party intent: "show recent orders/payments/records".
 * Never interpret an arbitrary request, analytics question, sale ranking or
 * provider document query as a license to read source rows.
 */
export function askTimelineQuestion(message: string):
  { days: 7 | 30 | 90; canonicalType?: CanonicalType } | null {
  if (message.length > 500) return null
  const text = message.toLocaleLowerCase().replaceAll('ё', 'е')
  // Product rankings and native documents require distinct provider evidence.
  // A record timeline must never impersonate either of those capabilities.
  if (/(?:топ|рейтинг|лидер|сам.{0,15}прода|best.?sell|top.?sell|документ|накладн|проводк)/iu
      .test(text)) return null
  const recent = /(?:покажи|показать|выведи|перечисли|список|последни[ех]|свежи[хе]|show|list|latest|recent)/iu
  const generic = /(?:запис|событи|records?|events?)/iu
  const types: Array<[RegExp, CanonicalType]> = [
    [/заказ|orders?/iu, 'order'],
    [/платеж|оплат|payments?/iu, 'payment'],
    [/клиент|customers?|clients?/iu, 'customer'],
    [/товар|продукт|products?/iu, 'product_or_service'],
    [/задач|tasks?/iu, 'external_task'],
    [/заяв|лид|leads?/iu, 'lead'],
    [/сообщени|коммуника|communications?/iu, 'communication'],
    [/реклам|маркетинг|marketing/iu, 'marketing_performance'],
    [/визит|посещени|sessions?/iu, 'web_session'],
    [/сотрудник|staff/iu, 'staff_member'],
    [/(?<![а-я])склад(?:ы|ов|ах)?(?![а-я])|точк|locations?/iu, 'location'],
    [/сделк|opportunities?/iu, 'opportunity'],
    [/брон|bookings?/iu, 'booking'],
  ]
  if (!recent.test(text)) return null
  const type = types.find(([pattern]) => pattern.test(text))?.[1]
  if (!type && !generic.test(text)) return null
  return {
    days: askRecordCountDays(message),
    ...(type ? { canonicalType: type } : {}),
  }
}
