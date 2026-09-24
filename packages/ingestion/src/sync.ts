import {
  decideRetry,
  isConnectorError,
  type ConnectorContext,
  type ConnectorCredentials,
  type ConnectorDefinition,
  type ConnectorLogger,
  type WebhookRequest,
} from '@aera/connector-sdk'
import type { Connection, ConnectionHealth, SyncJob, SyncJobKind, SyncJobState } from '@aera/domain'
import { emptyStats, ingestEvents, type IngestStats } from './pipeline'
import type { WorkspaceRepository } from './repository'

export type SyncDeps = {
  repo: WorkspaceRepository
  connector: ConnectorDefinition
  /** Resolved server-side from the encrypted credential store just before use. */
  credentials: ConnectorCredentials
  now: () => Date
  newId: () => string
  logger: ConnectorLogger
  maxAttempts?: number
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
    leaseExpiresAt: null,
    startedAt: input.at,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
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

const HEALTH_BY_ERROR: Record<string, { status: ConnectionHealth['status']; job: SyncJobState }> = {
  AUTH_EXPIRED: { status: 'action_required', job: 'auth_required' },
  AUTH_REVOKED: { status: 'action_required', job: 'auth_required' },
  AUTH_INVALID: { status: 'action_required', job: 'auth_required' },
  AUTH_SCOPE_MISSING: { status: 'action_required', job: 'auth_required' },
  RATE_LIMITED: { status: 'rate_limited', job: 'rate_limited' },
  MAPPING_REQUIRED: { status: 'action_required', job: 'mapping_required' },
  MAPPING_INVALID: { status: 'action_required', job: 'mapping_required' },
}

/**
 * Runs one sync job (incremental or reconciliation). Never silently stops: every exit path
 * records job state, cursor and connection health (blueprint §26).
 */
export async function runSync(
  deps: SyncDeps,
  connectionId: string,
  kind: Exclude<SyncJobKind, 'webhook'>,
  queuedJob?: SyncJob,
): Promise<SyncOutcome> {
  const { repo, connector, now } = deps
  const connection = await repo.getConnection(connectionId)
  if (!connection) throw new Error('Connection not found in workspace')
  const startedAt = now()
  if (
    queuedJob &&
    (queuedJob.workspaceId !== repo.workspaceId ||
      queuedJob.connectionId !== connectionId ||
      queuedJob.kind !== kind)
  )
    throw new Error('Queued sync job does not match execution context')
  const job: SyncJob = queuedJob
    ? {
        ...queuedJob,
        state: 'running',
        startedAt: startedAt.toISOString(),
        finishedAt: null,
        durationMs: null,
        errorCode: null,
        nextRetryAt: null,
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
        leaseExpiresAt: null,
        startedAt: startedAt.toISOString(),
        finishedAt: null,
        durationMs: null,
        errorCode: null,
      }
  await repo.saveSyncJob(job)
  const stats = emptyStats()
  const ctx = await contextFor(deps, connection)
  const cursorKind = kind === 'reconciliation' ? 'reconciliation' : 'incremental'
  const maxAttempts = deps.maxAttempts ?? 5
  const maxPages = deps.maxPages ?? 10_000

  let cursor = kind === 'reconciliation' ? null : job.cursor

  let attempt = 0
  let pages = 0
  try {
    if (kind === 'initial') cursor = (await connector.startInitialSync(ctx)).cursor
    while (pages < maxPages) {
      let batch
      try {
        batch =
          kind === 'reconciliation' && connector.reconcile
            ? await connector.reconcile(ctx, cursor)
            : await connector.runIncrementalSync(ctx, cursor)
      } catch (error) {
        attempt += 1
        const decision = decideRetry(error, attempt, maxAttempts, { baseMs: 0, maxMs: 0 })
        if (
          decision.action === 'retry' &&
          !(isConnectorError(error) && error.code === 'RATE_LIMITED')
        ) {
          job.retryCount += 1
          continue
        }
        throw error
      }
      attempt = 0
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
    const code = isConnectorError(error) ? error.code : 'SYNC_FAILED'
    const mapped = HEALTH_BY_ERROR[code] ?? { status: 'degraded' as const, job: 'failed' as const }
    job.state = mapped.job
    job.errorCode = code
    if (code === 'RATE_LIMITED' && isConnectorError(error)) {
      job.nextRetryAt = new Date(
        now().getTime() + (error.retryAfterSeconds ?? 60) * 1_000,
      ).toISOString()
    }
    await updateHealth(repo, connection, now, (h) => ({
      ...h,
      status: mapped.status,
      errorCount: h.errorCount + 1,
      lastErrorCode: code,
    }))
    await repo.upsertDataQualityIssue(
      {
        section: 'connection_health',
        code,
        severity: mapped.status === 'action_required' ? 'critical' : 'high',
        connectionId,
        affectedMetrics: [],
        messageKey: `dq.connection.${code}`,
        messageParams: { connection: connection.displayName },
        recommendedActionKey:
          mapped.status === 'action_required' ? 'dq.action.reconnect' : 'dq.action.waitRetry',
      },
      now().toISOString(),
    )
    deps.logger.warn('sync failed', { connectionId, jobId: job.id, code, connector: connector.key })
  }

  job.recordsNormalized = stats.normalized
  job.duplicates = stats.duplicates
  job.leaseExpiresAt = null
  job.finishedAt = now().toISOString()
  job.durationMs = now().getTime() - startedAt.getTime()
  await repo.saveSyncJob(job)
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
