import type { ConnectionHealth, ConnectionStatus } from './workspace'

export const SOURCE_HEALTH_STATES = [
  'HEALTHY',
  'DELAYED',
  'PARTIAL',
  'BROKEN',
  'AUTH_EXPIRED',
  'RATE_LIMITED',
] as const
export type SourceHealthState = (typeof SOURCE_HEALTH_STATES)[number]

export const INSIGHT_LIFECYCLE_STATES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED'] as const
export type InsightLifecycleState = (typeof INSIGHT_LIFECYCLE_STATES)[number]

export const INSIGHT_USEFULNESS_VALUES = ['USEFUL', 'NOT_USEFUL'] as const
export type InsightUsefulness = (typeof INSIGHT_USEFULNESS_VALUES)[number]

export const RECONCILIATION_MATCH_STATUSES = [
  'matched',
  'partial',
  'unmatched',
  'ambiguous',
] as const
export type ReconciliationMatchStatus = (typeof RECONCILIATION_MATCH_STATUSES)[number]

export const FORECAST_HORIZONS = ['D30', 'D14', 'D7'] as const
export type ForecastHorizon = (typeof FORECAST_HORIZONS)[number]

export const VALUE_EVENT_KINDS = [
  'FIRST_VALID_SYNC',
  'FIRST_REVENUE_BRIEF_VIEWED',
  'INSIGHT_FEEDBACK',
  'INSIGHT_LIFECYCLE',
  'EXECUTIVE_BRIEF',
  'ASK_AERA',
  'CHECKOUT_STARTED',
  'PAYMENT_SUCCEEDED',
  'PAYMENT_FAILED',
  'CONNECTION_CREATED',
] as const
export type ValueEventKind = (typeof VALUE_EVENT_KINDS)[number]

export function isValueEventKind(value: unknown): value is ValueEventKind {
  return VALUE_EVENT_KINDS.includes(value as ValueEventKind)
}

const AUTH_ERROR = /auth|token|oauth|401|403|expired/i

export type SourceHealthProjection = {
  connectionId: string
  displayName: string
  state: SourceHealthState
  lastSuccessAt: string | null
  reconnect: boolean
}

/** Maps stored connection health onto the Revenue Control reconnect vocabulary. */
export function projectSourceHealth(
  connection: {
    id: string
    displayName: string
    health: ConnectionHealth
  },
  options: { stale?: boolean } = {},
): SourceHealthProjection {
  const lastSuccessAt = lastSuccess(connection.health)
  const reported = sourceHealthState(connection.health)
  // A connector that reports healthy but missed the freshness SLA is delayed, not healthy.
  const state = reported === 'HEALTHY' && options.stale ? 'DELAYED' : reported
  return {
    connectionId: connection.id,
    displayName: connection.displayName || connection.id,
    state,
    lastSuccessAt,
    reconnect:
      state === 'AUTH_EXPIRED' ||
      state === 'BROKEN' ||
      state === 'RATE_LIMITED' ||
      state === 'DELAYED',
  }
}

export function lastSuccess(health: ConnectionHealth): string | null {
  return (
    health.lastApiSuccessAt ??
    health.lastIncrementalSyncAt ??
    health.lastWebhookAt ??
    health.lastReconciliationAt ??
    null
  )
}

function sourceHealthState(health: ConnectionHealth): SourceHealthState {
  const status: ConnectionStatus = health.status
  if (status === 'rate_limited') return 'RATE_LIMITED'
  if (status === 'disconnected') return 'BROKEN'
  if (status === 'action_required') {
    return health.lastErrorCode && AUTH_ERROR.test(health.lastErrorCode) ? 'AUTH_EXPIRED' : 'BROKEN'
  }
  if (status === 'degraded') return health.lastIncrementalSyncAt ? 'DELAYED' : 'PARTIAL'
  return 'HEALTHY'
}

export type InsightStateRecord = {
  workspaceId: string
  fingerprint: string
  lifecycle: InsightLifecycleState
  usefulness: InsightUsefulness | null
  updatedAt: string
}

export interface InsightStateStore {
  get(workspaceId: string, fingerprint: string): Promise<InsightStateRecord | undefined>
  list(workspaceId: string): Promise<InsightStateRecord[]>
  save(record: InsightStateRecord): Promise<InsightStateRecord>
}

export type ForecastSnapshotRecord = {
  id: string
  workspaceId: string
  horizon: ForecastHorizon
  asOf: string
  projectedMinor: number | null
  actualMinor: number | null
  createdAt: string
}

export interface ForecastSnapshotStore {
  record(input: ForecastSnapshotRecord): Promise<void>
  list(workspaceId: string): Promise<ForecastSnapshotRecord[]>
}

export function isInsightLifecycleState(value: unknown): value is InsightLifecycleState {
  return INSIGHT_LIFECYCLE_STATES.includes(value as InsightLifecycleState)
}

export function isInsightUsefulness(value: unknown): value is InsightUsefulness {
  return INSIGHT_USEFULNESS_VALUES.includes(value as InsightUsefulness)
}

export type AskAeraMessageRole = 'user' | 'assistant'

/** One persisted Ask AERA turn. The LLM only ever sees turns from the caller's current login session. */
export type AskAeraMessageRecord = {
  id: string
  workspaceId: string
  userId: string
  sessionId: string
  role: AskAeraMessageRole
  text: string
  kind: string | null
  /** Typed answer blocks of an assistant turn (ADR-025); absent or null for older turns. */
  blocks?: unknown[] | null
  createdAt: string
}

export interface AskAeraHistoryStore {
  append(records: readonly AskAeraMessageRecord[]): Promise<void>
  /** Newest `limit` messages of this user in this workspace, oldest first. */
  listRecent(workspaceId: string, userId: string, limit: number): Promise<AskAeraMessageRecord[]>
  /** Newest `limit` messages of one login session, oldest first. */
  listSession(
    workspaceId: string,
    userId: string,
    sessionId: string,
    limit: number,
  ): Promise<AskAeraMessageRecord[]>
}
