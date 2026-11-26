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

/**
 * A write Ask proposed and the person has not confirmed yet (ADR-025 step 7). `args` are
 * normalised by the server; `argsHash` binds a confirmation to exactly these arguments.
 */
export type AskPendingActionRecord = {
  id: string
  workspaceId: string
  actorId: string
  sessionId: string
  tool: string
  risk: 'T1' | 'T2'
  args: Record<string, unknown>
  argsHash: string
  preview: Record<string, unknown>
  status: 'proposed' | 'confirmed' | 'rejected' | 'expired' | 'failed' | 'unknown' | 'superseded'
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  result: Record<string, unknown> | null
  failure: string | null
}

export interface AskPendingActionStore {
  create(record: AskPendingActionRecord): Promise<void>
  get(workspaceId: string, id: string): Promise<AskPendingActionRecord | null>
  /**
   * Atomic claim: proposed → confirmed only for the same actor, session and argument hash
   * before expiry. Null when another request claimed it first or any condition fails.
   */
  claim(input: {
    workspaceId: string
    id: string
    actorId: string
    sessionId: string
    argsHash: string
    now: string
  }): Promise<AskPendingActionRecord | null>
  /** proposed → rejected/superseded/expired for the same actor; null when not proposed. */
  close(input: {
    workspaceId: string
    id: string
    actorId: string
    status: 'rejected' | 'superseded' | 'expired'
    now: string
  }): Promise<AskPendingActionRecord | null>
  /** The outcome of a claimed action. */
  finish(
    workspaceId: string,
    id: string,
    outcome: {
      status: 'confirmed' | 'failed' | 'unknown'
      result?: Record<string, unknown>
      failure?: string
    },
  ): Promise<void>
}

/**
 * Request counts per caller per fixed window, shared by every API instance. `hit` counts one
 * request atomically and returns the count in that window after it.
 */
export interface RateWindowStore {
  hit(input: { key: string; windowStart: string; now: string }): Promise<number>
}

export type IdempotencyClaim =
  | { state: 'claimed' }
  | { state: 'pending'; fingerprint: string }
  | { state: 'done'; fingerprint: string; result: Record<string, unknown> }

/**
 * One request per (workspace, key), shared by every API instance. `claim` inserts a pending row
 * or reports the existing one; an expired row (finished or abandoned) is claimed afresh.
 */
export interface IdempotencyStore {
  claim(input: {
    workspaceId: string
    key: string
    fingerprint: string
    now: string
    /** How long a pending claim holds before another request may take it over. */
    pendingUntil: string
  }): Promise<IdempotencyClaim>
  /** The stored outcome; replays read it until `expiresAt`. */
  complete(input: {
    workspaceId: string
    key: string
    result: Record<string, unknown>
    expiresAt: string
  }): Promise<void>
  /** A failed request gives the key back so a retry can run. */
  release(workspaceId: string, key: string): Promise<void>
  /** Deletes rows past their expiry; returns how many. */
  purgeExpired(now: string): Promise<number>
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
