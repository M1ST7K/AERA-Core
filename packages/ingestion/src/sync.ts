import {
  decideRetry,
  isConnectorError,
  type BackoffOptions,
  type ConnectorContext,
  type ConnectorCredentials,
  type ConnectorDefinition,
  type ConnectorLogger,
  type WebhookRequest,
} from '@aera/connector-sdk'
import type { Connection, ConnectionHealth, SyncJob, SyncJobKind, SyncJobState } from '@aera/domain'
import { emptyStats, ingestEvents, type IngestStats } from './pipeline'
import { ActiveSyncJobExistsError, type WorkspaceRepository } from './repository'

/**
 * Durable retry policy for sync jobs. The lease is renewed after every page, so it only has
 * to outlast one provider call plus ingestion of one page.
 */
export type SyncPolicy = {
  /** Executions of one job before a transient failure or repeated abandonment dead-letters it. */
  maxAttempts: number
  leaseMs: number
  backoff: BackoffOptions
}

export const DEFAULT_SYNC_POLICY: SyncPolicy = {
  maxAttempts: 5,
  leaseMs: 10 * 60_000,
  backoff: { baseMs: 30_000, maxMs: 30 * 60_000 },
}

/** The job's lease was reclaimed by another worker; this run must not write its outcome. */
export class SyncLeaseLostError extends Error {
  constructor(readonly jobId: string) {
    super('Sync job lease lost')
    this.name = 'SyncLeaseLostError'
  }
}

export type SyncDeps = {
  repo: WorkspaceRepository
  connector: ConnectorDefinition
  /** Resolved server-side from the encrypted credential store just before use. */
  credentials: ConnectorCredentials
  now: () => Date
  newId: () => string
  logger: ConnectorLogger
  policy?: Partial<SyncPolicy>
  maxPages?: number
}

export type SyncOutcome = { job: SyncJob; stats: IngestStats }

export async function enqueueSyncJob(
  repo: WorkspaceRepository,
  input: {
    id: string
    connectionId: string
    kind: Exclude<SyncJobKind, 'webhook'>
    at: string
  },
): Promise<{ job: SyncJob; created: boolean }> {
  const connection = await repo.getConnection(input.connectionId)
  if (!connection || connection.health.status === 'disconnected')
    throw new Error('Connection not found in workspace')
  const cursorKind = input.kind === 'reconciliation' ? 'reconciliation' : 'incremental'
  const job: SyncJob = {
    id: input.id,
    workspaceId: repo.workspaceId,
    connectionId: input.connectionId,
    kind: input.kind,
    state: 'queued',
    cursor: await repo.getCursor(input.connectionId, cursorKind),
    recordsFetched: 0,
    recordsNormalized: 0,
    duplicates: 0,
    warnings: [],
    retryCount: 0,
    nextRetryAt: null,
    startedAt: input.at,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    leaseExpiresAt: null,
    leaseOwner: null,
  }
  return repo.insertSyncJobUnlessPending(job)
}

function contextFor(deps: SyncDeps, connection: Connection): Promise<ConnectorContext> {
  return deps.repo.getWorkspace().then((workspace) => ({
    workspaceId: deps.repo.workspaceId,
    connectionId: connection.id,
    credentials: deps.credentials,
    config: {},
    historyFrom: new Date(
      deps.now().getTime() - workspace.entitlements.historyDays * 86_400_000,
    ).toISOString(),
    now: deps.now,
    logger: deps.logger,
  }))
}

/** Outcomes that need a person to act (reconnect, fix mapping); retrying cannot fix them. */
const HUMAN_ACTION: Record<string, SyncJobState> = {
  AUTH_EXPIRED: 'auth_required',
  AUTH_REVOKED: 'auth_required',
  AUTH_INVALID: 'auth_required',
  AUTH_SCOPE_MISSING: 'auth_required',
  MAPPING_REQUIRED: 'mapping_required',
  MAPPING_INVALID: 'mapping_required',
}

type FailureOutcome = {
  state: SyncJobState
  health: ConnectionHealth['status']
  nextRetryAt: string | null
  retried: boolean
}

function classifyFailure(
  error: unknown,
  code: string,
  attempt: number,
  policy: SyncPolicy,
  now: Date,
): FailureOutcome {
  const humanState = HUMAN_ACTION[code]
  if (humanState)
    return { state: humanState, health: 'action_required', nextRetryAt: null, retried: false }
  // A provider-directed pause is not a failure of the job and does not use up its attempts.
  if (code === 'RATE_LIMITED' && isConnectorError(error)) {
    const at = new Date(now.getTime() + (error.retryAfterSeconds ?? 60) * 1_000)
    return {
      state: 'rate_limited',
      health: 'rate_limited',
      nextRetryAt: at.toISOString(),
      retried: false,
    }
  }
  const decision = decideRetry(error, attempt, policy.maxAttempts, policy.backoff)
  if (decision.action === 'retry')
    return {
      state: 'queued',
      health: 'degraded',
      nextRetryAt: new Date(now.getTime() + decision.delayMs).toISOString(),
      retried: true,
    }
  return {
    state: decision.action === 'dead_letter' ? 'dead_lettered' : 'failed',
    health: 'degraded',
    nextRetryAt: null,
    retried: false,
  }
}

/**
 * Runs one sync job (initial, incremental or reconciliation). Never silently stops: every exit
 * path records job state, cursor and connection health (blueprint §26).
 *
 * The job is held under a lease for the whole run. Without `queuedJob` a new job is created
 * under a fresh lease; with it, the job must already be claimed. The lease is renewed after
 * every provider page and every job write is fenced on it, so if this run stalls past its
 * lease and another worker reclaims the job, this run stops with SyncLeaseLostError instead
 * of overwriting the new holder's state.
 */
export async function runSync(
  deps: SyncDeps,
  connectionId: string,
  kind: Exclude<SyncJobKind, 'webhook'>,
  queuedJob?: SyncJob,
): Promise<SyncOutcome> {
  const { repo, connector, now } = deps
  const policy: SyncPolicy = { ...DEFAULT_SYNC_POLICY, ...deps.policy }
  const connection = await repo.getConnection(connectionId)
  if (!connection) throw new Error('Connection not found in workspace')
  const startedAt = now()
  const leaseUntil = () => new Date(now().getTime() + policy.leaseMs).toISOString()
  if (
    queuedJob &&
    (queuedJob.workspaceId !== repo.workspaceId ||
      queuedJob.connectionId !== connectionId ||
      queuedJob.kind !== kind)
  )
    throw new Error('Queued sync job does not match execution context')
  if (queuedJob && (queuedJob.state !== 'running' || !queuedJob.leaseOwner))
    throw new Error('Queued sync job must be claimed before it runs')

  const leaseOwner = queuedJob?.leaseOwner ?? deps.newId()
  const job: SyncJob = queuedJob
    ? {
        ...queuedJob,
        startedAt: startedAt.toISOString(),
        finishedAt: null,
        durationMs: null,
        errorCode: null,
        nextRetryAt: null,
        leaseExpiresAt: leaseUntil(),
      }
    : {
        id: deps.newId(),
        workspaceId: repo.workspaceId,
        connectionId,
        kind,
        state: 'running',
        cursor: await repo.getCursor(connectionId, kind === 'initial' ? 'incremental' : kind),
        recordsFetched: 0,
        recordsNormalized: 0,
        duplicates: 0,
        warnings: [],
        retryCount: 0,
        nextRetryAt: null,
        startedAt: startedAt.toISOString(),
        finishedAt: null,
        durationMs: null,
        errorCode: null,
        leaseExpiresAt: leaseUntil(),
        leaseOwner,
      }
  if (queuedJob) {
    if (!(await repo.updateLeasedSyncJob(job, leaseOwner))) throw new SyncLeaseLostError(job.id)
  } else {
    const inserted = await repo.insertSyncJobUnlessPending(job)
    if (!inserted.created) throw new ActiveSyncJobExistsError(inserted.job.id)
  }
  const renewLease = async () => {
    job.leaseExpiresAt = leaseUntil()
    if (!(await repo.renewSyncJobLease(job.id, leaseOwner, job.leaseExpiresAt)))
      throw new SyncLeaseLostError(job.id)
  }

  const stats = emptyStats()
  const ctx = await contextFor(deps, connection)
  const cursorKind = kind === 'reconciliation' ? 'reconciliation' : 'incremental'
  const maxPages = deps.maxPages ?? 10_000

  let cursor = kind === 'reconciliation' ? null : job.cursor
  let pages = 0
  try {
    if (kind === 'initial') cursor = (await connector.startInitialSync(ctx)).cursor
    while (pages < maxPages) {
      const batch =
        kind === 'reconciliation' && connector.reconcile
          ? await connector.reconcile(ctx, cursor)
          : await connector.runIncrementalSync(ctx, cursor)
      // Checked before ingesting or moving the cursor, so a stalled run whose job was
      // reclaimed does not advance state behind the new holder's back.
      await renewLease()
      pages += 1
      job.recordsFetched += batch.events.length
      const pageStats = await ingestEvents(
        { repo, connection, connector, now, newId: deps.newId },
        batch.events,
      )
      accumulate(stats, pageStats)
      cursor = batch.nextCursor
      if (kind !== 'reconciliation') await repo.setCursor(connectionId, cursorKind, cursor)
      if (!batch.hasMore) break
    }
    job.state = stats.failed > 0 ? 'partial' : 'succeeded'
    if (stats.unmappedStatuses > 0) job.warnings.push('UNMAPPED_STATUSES')
    await updateHealth(repo, connection, now, (h) => ({
      ...h,
      status: 'healthy',
      lastApiSuccessAt: now().toISOString(),
      ...(kind === 'reconciliation'
        ? { lastReconciliationAt: now().toISOString() }
        : { lastIncrementalSyncAt: now().toISOString() }),
      errorCount: 0,
    }))
    await repo.clearDataQualityIssues(
      (i) => i.connectionId === connectionId && i.section === 'connection_health',
    )
  } catch (error) {
    if (error instanceof SyncLeaseLostError) throw error
    const code = isConnectorError(error) ? error.code : 'SYNC_FAILED'
    const outcome = classifyFailure(error, code, job.retryCount + 1, policy, now())
    job.state = outcome.state
    job.errorCode = code
    job.nextRetryAt = outcome.nextRetryAt
    if (outcome.retried) job.retryCount += 1
    await updateHealth(repo, connection, now, (h) => ({
      ...h,
      status: outcome.health,
      errorCount: h.errorCount + 1,
      lastErrorCode: code,
    }))
    const waiting = outcome.state === 'queued' || outcome.state === 'rate_limited'
    await repo.upsertDataQualityIssue(
      {
        section: 'connection_health',
        code,
        severity: outcome.health === 'action_required' ? 'critical' : 'high',
        connectionId,
        affectedMetrics: [],
        messageKey: `dq.connection.${code}`,
        messageParams: { connection: connection.displayName },
        recommendedActionKey:
          outcome.health === 'action_required'
            ? 'dq.action.reconnect'
            : waiting
              ? 'dq.action.waitRetry'
              : 'dq.action.syncNow',
      },
      now().toISOString(),
    )
    deps.logger.warn('sync failed', {
      connectionId,
      jobId: job.id,
      code,
      state: job.state,
      connector: connector.key,
    })
  }

  job.recordsNormalized = stats.normalized
  job.duplicates = stats.duplicates
  job.finishedAt = now().toISOString()
  job.durationMs = now().getTime() - startedAt.getTime()
  job.leaseExpiresAt = null
  job.leaseOwner = null
  if (!(await repo.updateLeasedSyncJob(job, leaseOwner))) throw new SyncLeaseLostError(job.id)
  return { job, stats }
}

export async function processWebhook(
  deps: SyncDeps,
  connectionId: string,
  request: WebhookRequest,
): Promise<IngestStats> {
  const { repo, connector, now } = deps
  const connection = await repo.getConnection(connectionId)
  if (!connection) throw new Error('Connection not found in workspace')
  if (!connector.handleWebhook) throw new Error('Connector does not accept webhooks')
  const ctx = await contextFor(deps, connection)
  const events = await connector.handleWebhook(ctx, request)
  const stats = await ingestEvents({ repo, connection, connector, now, newId: deps.newId }, events)
  await updateHealth(repo, connection, now, (h) => ({ ...h, lastWebhookAt: now().toISOString() }))
  return stats
}

async function updateHealth(
  repo: WorkspaceRepository,
  connection: Connection,
  _now: () => Date,
  update: (health: ConnectionHealth) => ConnectionHealth,
) {
  const current = (await repo.getConnection(connection.id)) ?? connection
  await repo.saveConnection({ ...current, health: update(current.health) })
}

function accumulate(into: IngestStats, from: IngestStats) {
  for (const key of Object.keys(into) as Array<keyof IngestStats>) into[key] += from[key]
}
