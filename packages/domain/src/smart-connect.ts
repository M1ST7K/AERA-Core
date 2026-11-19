import type { Connection, ConnectionStatus } from './workspace'
import type { SyncJob } from './audit'

/**
 * Smart Connect (ТЗ v1.0 §10): the connect attempt is a server-side session independent of the
 * connection it creates or reconnects, so the customer can close the tab and come back, and a
 * failed or cancelled reconnect never touches the live connection.
 */

export const CONNECT_ATTEMPT_STATES = [
  'WAITING_PROVIDER_AUTH',
  'WAITING_API_KEY',
  'WAITING_WEBHOOK',
  'WAITING_INTEGRATOR',
  'BLOCKED',
  'COMPLETED_AUTHORIZED',
  'CANCELLED',
  'FAILED',
  'EXPIRED',
] as const
export type ConnectAttemptState = (typeof CONNECT_ATTEMPT_STATES)[number]

export const TERMINAL_CONNECT_ATTEMPT_STATES: ReadonlySet<ConnectAttemptState> = new Set([
  'COMPLETED_AUTHORIZED',
  'CANCELLED',
  'FAILED',
  'EXPIRED',
])

/** How long an attempt waits for the customer, aligned with the OAuth state lifetime. */
export const CONNECT_ATTEMPT_TTL_MS = 30 * 60_000

export type ConnectAttempt = {
  id: string
  workspaceId: string
  actorId: string
  providerId: string
  /** Planned method (oauth, provider_install, api_key, webhook, integrator, unsupported). */
  method: string
  /** Reconnect target; never modified by this attempt unless it completes. */
  targetConnectionId: string | null
  idempotencyKey: string
  state: ConnectAttemptState
  /** Safe failure code only (ТЗ 19.3); never provider text. */
  failureCode: string | null
  connectionId: string | null
  manifestVersion: string
  createdAt: string
  updatedAt: string
  expiresAt: string
}

export function isTerminalAttempt(state: ConnectAttemptState): boolean {
  return TERMINAL_CONNECT_ATTEMPT_STATES.has(state)
}

/** The state an attempt starts in for the planned main action. */
export function initialAttemptState(action: string): ConnectAttemptState {
  switch (action) {
    case 'connect':
    case 'install':
    case 'login':
      return 'WAITING_PROVIDER_AUTH'
    case 'api_key':
      return 'WAITING_API_KEY'
    case 'webhook':
      return 'WAITING_WEBHOOK'
    case 'integrator':
      return 'WAITING_INTEGRATOR'
    default:
      return 'BLOCKED'
  }
}

/** Allowed transitions; anything else is refused so a replayed callback cannot rewrite history. */
export function canTransitionAttempt(from: ConnectAttemptState, to: ConnectAttemptState): boolean {
  if (isTerminalAttempt(from)) return false
  if (to === 'CANCELLED' || to === 'EXPIRED' || to === 'FAILED') return true
  if (to === 'COMPLETED_AUTHORIZED') return from !== 'BLOCKED'
  return false
}

/** Record only a normalized non-secret failure code while a pending OAuth selection can
 * still be retried. This is NOT a state-machine transition or renewed authorization. */
export function canAnnotateRetryableAttempt(
  from: ConnectAttemptState,
  change: {
    state: ConnectAttemptState
    failureCode?: string | null
    connectionId?: string | null
  },
): boolean {
  return (
    from === 'WAITING_PROVIDER_AUTH' &&
    change.state === 'WAITING_PROVIDER_AUTH' &&
    typeof change.failureCode === 'string' &&
    /^[A-Z][A-Z0-9_]{0,63}$/.test(change.failureCode) &&
    change.connectionId === undefined
  )
}

/** The stored state, with an overdue waiting attempt reported as expired. */
export function effectiveAttemptState(attempt: ConnectAttempt, now: Date): ConnectAttemptState {
  if (!isTerminalAttempt(attempt.state) && Date.parse(attempt.expiresAt) <= now.getTime())
    return 'EXPIRED'
  return attempt.state
}

/**
 * Customer-facing lifecycle of a connection (ТЗ §10.2), derived from stored facts so it never
 * claims more than is known: authorization is not loaded data, and a failed last sync is not
 * "connected".
 */
export const CONNECTION_LIFECYCLES = [
  'AUTHORIZED',
  'INITIAL_SYNC_RUNNING',
  'CONNECTED',
  'PARTIAL_DATA',
  'DEGRADED',
  'ACTION_REQUIRED',
  'PAUSED',
  'DISCONNECTED',
] as const
export type ConnectionLifecycle = (typeof CONNECTION_LIFECYCLES)[number]

const ACTION_STATUSES: ReadonlySet<ConnectionStatus> = new Set(['action_required'])
const DEGRADED_STATUSES: ReadonlySet<ConnectionStatus> = new Set(['degraded', 'rate_limited'])

export function connectionLifecycle(input: {
  connection: Pick<Connection, 'health'>
  paused: boolean
  jobs: readonly Pick<SyncJob, 'state' | 'startedAt' | 'finishedAt'>[]
}): ConnectionLifecycle {
  const { health } = input.connection
  if (health.status === 'disconnected') return 'DISCONNECTED'
  if (input.paused) return 'PAUSED'
  if (ACTION_STATUSES.has(health.status)) return 'ACTION_REQUIRED'
  const finished = input.jobs.filter((j) => j.finishedAt !== null)
  const everSucceeded =
    finished.some((j) => j.state === 'succeeded' || j.state === 'partial') ||
    health.lastIncrementalSyncAt !== undefined ||
    health.lastWebhookAt !== undefined
  // A queued retry after a failed initial read is not active data loading.
  // Persisted degraded/rate-limited health takes precedence over job queue presence.
  if (DEGRADED_STATUSES.has(health.status)) return 'DEGRADED'
  const running = input.jobs.some((j) => j.state === 'running' || j.state === 'queued')
  if (!everSucceeded) return running ? 'INITIAL_SYNC_RUNNING' : 'AUTHORIZED'
  const last = [...finished].sort((a, b) =>
    (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''),
  )[0]
  if (last?.state === 'partial') return 'PARTIAL_DATA'
  if (last && last.state !== 'succeeded' && last.state !== 'cancelled') return 'DEGRADED'
  return 'CONNECTED'
}
