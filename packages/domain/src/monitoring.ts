import {
  isEventOnlyConnection,
  type Connection,
  type ConnectionHealth,
  type ConnectionStatus,
} from './workspace'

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

/**
 * One health model for a source, shared by every surface that explains it to a person.
 *
 * - `ok`: data is arriving. A single retried network error, a 429 or a 5xx between successes is
 *   not a problem the owner has to see; neither is a partial scan (that is a data-quality issue).
 * - `delayed`: no new data for longer than two missed scheduled syncs (and never sooner than the
 *   product's one-hour freshness bar), with no failing attempt to blame.
 * - `retrying`: the same delay, while AERA keeps retrying a transient failure by itself.
 * - `needs_action`: only a person can fix it; `reason` says what and `action` how.
 */
export const SOURCE_HEALTH_MODEL_STATES = ['ok', 'delayed', 'retrying', 'needs_action'] as const
export type SourceHealthModelState = (typeof SOURCE_HEALTH_MODEL_STATES)[number]

export const SOURCE_ACTION_REASONS = [
  /** The provider answered that the credentials are invalid, expired or revoked (confirmed). */
  'credentials_invalid',
  /** The credentials work, but the connected user may not read this data. */
  'access_denied',
  /** Statuses or fields must be mapped before the data can be used. */
  'mapping_required',
  /** The provider has not approved AERA's application yet. */
  'provider_approval',
  /** The source was disconnected (by a person or by the provider revoking the grant). */
  'disconnected',
  /** Any other failure a retry cannot fix. */
  'source_error',
] as const
export type SourceActionReason = (typeof SOURCE_ACTION_REASONS)[number]

export type SourceHealthModel = {
  state: SourceHealthModelState
  reason: SourceActionReason | null
  /** `reconnect` keeps the source and all its history; `open_source` opens its settings. */
  action: 'reconnect' | 'open_source' | null
  /** The last time the source brought data, or null when it never has (unknown, never 0). */
  lastSuccessAt: string | null
}

export const SOURCE_HEALTH_THRESHOLDS = {
  /** The worker's default schedule (AERA_SYNC_INTERVAL_MS). */
  syncIntervalMs: 5 * 60_000,
  /** Scheduled syncs that may pass without data before a source counts as delayed. */
  missedSyncs: 2,
  /** Never call a source delayed sooner than the product-wide freshness bar. */
  minimumDelayMs: 60 * 60_000,
} as const

const CREDENTIAL_CODES = new Set(['AUTH_INVALID', 'AUTH_EXPIRED', 'AUTH_REVOKED'])
/** Legacy stored codes such as `oauth_expired`; a missing scope is never a credential problem. */
const LEGACY_CREDENTIAL = /auth|token|oauth|401|expired/i
const TRANSIENT_CODES = new Set(['PROVIDER_UNAVAILABLE', 'RATE_LIMITED', 'SYNC_FAILED'])

function isCredentialFailure(code: string | undefined): boolean {
  if (!code) return false
  if (CREDENTIAL_CODES.has(code)) return true
  return LEGACY_CREDENTIAL.test(code) && !/scope|403|mapping/i.test(code)
}

function actionReason(health: ConnectionHealth): SourceActionReason {
  if (health.status === 'disconnected') return 'disconnected'
  const code = health.lastErrorCode
  if (isCredentialFailure(code)) return 'credentials_invalid'
  if (code === 'AUTH_SCOPE_MISSING' || code === 'RESOURCE_ACCESS_DENIED') return 'access_denied'
  if (code === 'MAPPING_REQUIRED' || code === 'MAPPING_INVALID') return 'mapping_required'
  if (code === 'PROVIDER_APP_APPROVAL_REQUIRED') return 'provider_approval'
  return 'source_error'
}

/** The latest moment the source proved it works: a sync, a reconciliation or a webhook. */
export function lastSuccess(health: ConnectionHealth): string | null {
  const times = [
    health.lastApiSuccessAt,
    health.lastIncrementalSyncAt,
    health.lastWebhookAt,
    health.lastReconciliationAt,
  ].filter((t): t is string => typeof t === 'string' && Number.isFinite(Date.parse(t)))
  if (times.length === 0) return null
  return times.reduce((latest, t) => (Date.parse(t) > Date.parse(latest) ? t : latest))
}

/** Milliseconds without data after which a polled source is delayed. */
export function sourceDelayThresholdMs(
  syncIntervalMs: number = SOURCE_HEALTH_THRESHOLDS.syncIntervalMs,
) {
  // Last success at t0: the syncs due at t0+I and t0+2I are missed once t0+3I passes
  // (one interval of grace for the second run to finish).
  return Math.max(
    SOURCE_HEALTH_THRESHOLDS.minimumDelayMs,
    (SOURCE_HEALTH_THRESHOLDS.missedSyncs + 1) * syncIntervalMs,
  )
}

export function sourceHealthModel(
  connection: Pick<Connection, 'health' | 'capabilities'> & { createdAt?: string },
  now: Date,
  options: { syncIntervalMs?: number } = {},
): SourceHealthModel {
  const health = connection.health
  const lastSuccessAt = lastSuccess(health)
  if (needsPerson(health)) {
    const reason = actionReason(health)
    return {
      state: 'needs_action',
      reason,
      action:
        reason === 'credentials_invalid' || reason === 'disconnected' ? 'reconnect' : 'open_source',
      lastSuccessAt,
    }
  }
  if (isEventOnlyConnection(connection))
    return { state: 'ok', reason: null, action: null, lastSuccessAt }
  const since = lastSuccessAt ?? connection.createdAt ?? null
  const age = since === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(since)
  if (age <= sourceDelayThresholdMs(options.syncIntervalMs))
    return { state: 'ok', reason: null, action: null, lastSuccessAt }
  const failing =
    health.status === 'rate_limited' ||
    (health.status === 'degraded' &&
      health.errorCount > 0 &&
      (health.lastErrorCode === undefined || TRANSIENT_CODES.has(health.lastErrorCode)))
  return {
    state: failing ? 'retrying' : 'delayed',
    reason: null,
    action: failing ? null : 'open_source',
    lastSuccessAt,
  }
}

/**
 * A person must act: the source is stopped, or it reads but the connected user may not read a
 * resource (fresh timestamps with no data are not a healthy source).
 */
function needsPerson(health: ConnectionHealth): boolean {
  return (
    health.status === 'disconnected' ||
    health.status === 'action_required' ||
    (health.status === 'degraded' && health.lastErrorCode === 'RESOURCE_ACCESS_DENIED')
  )
}

export type SourceHealthProjection = {
  connectionId: string
  displayName: string
  state: SourceHealthState
  lastSuccessAt: string | null
  /** True only when reconnecting is the fix: confirmed invalid credentials or a disconnect. */
  reconnect: boolean
  /** Why a person must act; null while AERA can fix it alone. */
  reason: SourceActionReason | null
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
  const reason = needsPerson(connection.health) ? actionReason(connection.health) : null
  return {
    connectionId: connection.id,
    displayName: connection.displayName || connection.id,
    state,
    lastSuccessAt,
    // A delay or a provider rate limit heals by itself: reconnecting would not help.
    reconnect: reason === 'credentials_invalid' || reason === 'disconnected',
    reason,
  }
}

function sourceHealthState(health: ConnectionHealth): SourceHealthState {
  const status: ConnectionStatus = health.status
  if (status === 'rate_limited') return 'RATE_LIMITED'
  if (status === 'disconnected') return 'BROKEN'
  if (status === 'action_required')
    return isCredentialFailure(health.lastErrorCode) ? 'AUTH_EXPIRED' : 'BROKEN'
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
