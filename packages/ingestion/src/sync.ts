import {
  decideRetry,
  isConnectorError,
  type BackoffOptions,
  type ConnectorContext,
  type ConnectorCredentials,
  type CredentialStore,
  type ConnectorDefinition,
  type ConnectorLogger,
  type WebhookRequest,
} from '@aera/connector-sdk'
import {
  CAPABILITY_FOR_TYPE,
  type CanonicalType,
  type Connection,
  type ConnectionHealth,
  type SyncJob,
  type SyncJobKind,
  type SyncJobState,
} from '@aera/domain'
import { emptyStats, ingestEvents, type IngestStats } from './pipeline'
import {
  ActiveSyncJobExistsError,
  ConnectionPausedError,
  type WorkspaceRepository,
} from './repository'

/** Metrics counted from a canonical type alone; they become unknown when its resource is off. */
const UNAVAILABLE_METRICS: Partial<Record<CanonicalType, string[]>> = {
  lead: ['leads', 'qualified_leads'],
  customer: ['customers'],
}

/**
 * Durable retry policy for sync jobs. While a job executes, its lease is renewed after every
 * page and by a periodic heartbeat, so a live worker keeps it even through a slow provider
 * call; a dead worker stops renewing and the lease expires.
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

const MIN_HEARTBEAT_MS = 1_000

/** Heartbeat period: a third of the lease, at least 1 s, and never above half the lease. */
export function leaseHeartbeatMs(leaseMs: number): number {
  return Math.min(Math.max(MIN_HEARTBEAT_MS, Math.floor(leaseMs / 3)), Math.floor(leaseMs / 2))
}

type LeaseHeartbeat = { readonly lost: boolean; stop: () => Promise<void> }

/**
 * Renews the persisted lease on a timer. The timer only extends a lease this run still owns
 * (`renew` is fenced on the lease owner); it never decides ownership. Once a renewal reports the
 * lease gone, `lost` stays true and the timer stops.
 */
function startLeaseHeartbeat(
  intervalMs: number,
  renew: () => Promise<boolean>,
  onError: (error: unknown) => void,
): LeaseHeartbeat {
  let lost = false
  let inflight: Promise<void> | undefined
  const timer = setInterval(() => {
    if (lost || inflight) return
    inflight = renew()
      .then((owned) => {
        if (owned) return
        lost = true
        clearInterval(timer)
      }, onError)
      .finally(() => {
        inflight = undefined
      })
  }, intervalMs)
  ;(timer as { unref?: () => void }).unref?.()
  return {
    get lost() {
      return lost
    },
    stop: async () => {
      clearInterval(timer)
      await inflight
    },
  }
}

/**
 * Optional source-specific enrichment that must observe/write the records produced by this sync.
 * It executes fail-soft while the same durable lease is still held, so a second sync cannot race
 * a full-record enrichment write. `credentials` are reloaded after the connector had a chance to
 * rotate OAuth tokens; `credentialStore` lets enrichment rotate them again if its own request
 * encounters expiry. Call `ensureLease` immediately before the write phase after provider I/O.
 */
export type SuccessfulSyncExtensionInput = {
  repo: WorkspaceRepository
  connection: Connection
  credentials: ConnectorCredentials
  credentialStore?: CredentialStore
  kind: Exclude<SyncJobKind, 'webhook'>
  job: SyncJob
  ensureLease: () => Promise<void>
}

export type SuccessfulSyncExtension = (input: SuccessfulSyncExtensionInput) => Promise<void>

export type SyncDeps = {
  repo: WorkspaceRepository
  connector: ConnectorDefinition
  /** Resolved server-side from the encrypted credential store just before use. */
  credentials: ConnectorCredentials
  /** Persists rotated credentials (OAuth refresh) back to the encrypted store. */
  credentialStore?: CredentialStore
  /** DB-backed, per-base distributed Airtable read budget. */
  providerRequestGate?: ConnectorContext['providerRequestGate']
  scopedRequestGate?: ConnectorContext['scopedRequestGate']
  /** Reloads credentials after connector requests may have rotated OAuth tokens. */
  reloadCredentials?: () => Promise<ConnectorCredentials>
  /** Non-critical provider enrichment executed before this job releases its durable lease. */
  afterSuccessfulSync?: SuccessfulSyncExtension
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
  if (await repo.getConnectionPause(input.connectionId))
    throw new ConnectionPausedError(input.connectionId)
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

async function contextFor(deps: SyncDeps, connection: Connection): Promise<ConnectorContext> {
  const [workspace, mapping] = await Promise.all([
    deps.repo.getWorkspace(),
    deps.repo.getMapping(connection.id),
  ])
  return {
    workspaceId: deps.repo.workspaceId,
    connectionId: connection.id,
    credentials: deps.credentials,
    ...(deps.credentialStore ? { credentialStore: deps.credentialStore } : {}),
    ...(deps.providerRequestGate ? { providerRequestGate: deps.providerRequestGate } : {}),
    ...(deps.scopedRequestGate ? { scopedRequestGate: deps.scopedRequestGate } : {}),
    config: connection.config ?? {},
    ...(mapping ? { mapping } : {}),
    historyFrom: new Date(
      deps.now().getTime() - workspace.entitlements.historyDays * 86_400_000,
    ).toISOString(),
    now: deps.now,
    logger: deps.logger,
  }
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

/** How long AERA waits before re-checking a first credential refusal. */
export const CREDENTIAL_CONFIRM_DELAY_MS = 2 * 60_000

const CREDENTIAL_REFUSALS = new Set(['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_INVALID'])

function classifyFailure(
  error: unknown,
  code: string,
  attempt: number,
  policy: SyncPolicy,
  now: Date,
  previousCode: string | undefined,
): FailureOutcome {
  // A single 401 is not proof the credentials are gone: providers return spurious refusals during
  // their own incidents. Ask a person to reconnect only after the same refusal repeats.
  if (CREDENTIAL_REFUSALS.has(code) && previousCode !== code)
    return {
      state: 'queued',
      health: 'degraded',
      nextRetryAt: new Date(now.getTime() + CREDENTIAL_CONFIRM_DELAY_MS).toISOString(),
      retried: true,
    }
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
 * The job is held under a lease for the whole run, including a configured successful-sync
 * enrichment. Without `queuedJob` a new job is created under a fresh lease; with it, the job must
 * already be claimed. The lease is renewed by a heartbeat while the run executes and after every
 * provider page, and every renewal and job write is fenced on the lease owner. If this run still
 * loses the lease (event loop blocked, database unreachable) and another worker reclaims the job,
 * it stops with SyncLeaseLostError at the next page, enrichment-write, cursor or outcome boundary
 * instead of overwriting the new holder's state.
 */
export async function runSync(
  deps: SyncDeps,
  connectionId: string,
  kind: Exclude<SyncJobKind, 'webhook'>,
  queuedJob?: SyncJob,
): Promise<SyncOutcome> {
  const { repo, now } = deps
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
  // A pause wins over work already queued: the claimed job ends cancelled without a provider call.
  if (await repo.getConnectionPause(connectionId)) {
    if (!queuedJob) throw new ConnectionPausedError(connectionId)
    const at = now().toISOString()
    const cancelled: SyncJob = {
      ...queuedJob,
      state: 'cancelled',
      errorCode: 'CONNECTION_PAUSED',
      finishedAt: at,
      durationMs: 0,
      leaseExpiresAt: null,
      leaseOwner: null,
    }
    if (!(await repo.updateLeasedSyncJob(cancelled, queuedJob.leaseOwner!)))
      throw new SyncLeaseLostError(queuedJob.id)
    return { job: cancelled, stats: emptyStats() }
  }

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
  const heartbeat = startLeaseHeartbeat(
    leaseHeartbeatMs(policy.leaseMs),
    async () => {
      const until = leaseUntil()
      const owned = await repo.renewSyncJobLease(job.id, leaseOwner, until)
      if (owned) job.leaseExpiresAt = until
      return owned
    },
    // A failed renewal is retried on the next beat; the persisted lease stays authoritative.
    (error) =>
      deps.logger.warn('sync lease heartbeat failed', {
        jobId: job.id,
        error: error instanceof Error ? error.name : 'unknown',
      }),
  )
  try {
    return await executeLeasedSync(deps, policy, connection, kind, job, leaseOwner, heartbeat)
  } finally {
    await heartbeat.stop()
  }
}

async function executeLeasedSync(
  deps: SyncDeps,
  policy: SyncPolicy,
  connection: Connection,
  kind: Exclude<SyncJobKind, 'webhook'>,
  job: SyncJob,
  leaseOwner: string,
  heartbeat: LeaseHeartbeat,
): Promise<SyncOutcome> {
  const { repo, connector, now } = deps
  const connectionId = connection.id
  const startedAt = new Date(job.startedAt)
  const leaseUntil = () => new Date(now().getTime() + policy.leaseMs).toISOString()
  const assertLease = () => {
    if (heartbeat.lost) throw new SyncLeaseLostError(job.id)
  }
  const renewLease = async () => {
    assertLease()
    const until = leaseUntil()
    if (!(await repo.renewSyncJobLease(job.id, leaseOwner, until)))
      throw new SyncLeaseLostError(job.id)
    job.leaseExpiresAt = until
  }

  const stats = emptyStats()
  const ctx = await contextFor(deps, connection)
  const cursorKind = kind === 'reconciliation' ? 'reconciliation' : 'incremental'
  const maxPages = deps.maxPages ?? 10_000

  let cursor = kind === 'reconciliation' ? null : job.cursor
  let pages = 0
  // A bounded scan is not complete merely because this worker stopped iterating.
  // Preserve the cursor and show partial coverage when the page budget is exhausted.
  let scanComplete = false
  let haltedOnFailedPage = false
  let haltedOnMissingExternalId = false
  const unavailable = new Map<
    string,
    { canonicalType: CanonicalType; reason: 'switched_off' | 'access_denied' }
  >()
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
      for (const warning of batch.warnings ?? [])
        if (!job.warnings.includes(warning)) job.warnings.push(warning)
      for (const item of batch.unavailable ?? [])
        unavailable.set(item.providerEntityType, {
          canonicalType: item.canonicalType,
          reason: item.reason ?? 'switched_off',
        })
      const pageStats = await ingestEvents(
        { repo, connection, connector, now, newId: deps.newId, retryFailedSnapshots: true },
        batch.events,
      )
      accumulate(stats, pageStats)
      // A page is not checkpointable while any of its provider rows failed canonical
      // normalization. Keep the last committed cursor so the next authorized poll
      // fetches the failed snapshot again; successfully ingested rows are idempotent.
      // Otherwise advancing the watermark makes a failed raw envelope unreachable.
      if (pageStats.failed > 0) {
        haltedOnFailedPage = true
        if (!job.warnings.includes('NORMALIZATION_FAILED'))
          job.warnings.push('NORMALIZATION_FAILED')
        break
      }
      // REST providers can return an HTTP 200 page containing rows with no extractable
      // external ID. Those records never reach ingestEvents, so stats.failed cannot
      // detect them. Do not checkpoint past an unidentifiable row.
      if (batch.warnings?.includes('RECORD_WITHOUT_EXTERNAL_ID')) {
        haltedOnMissingExternalId = true
        break
      }
      cursor = batch.nextCursor
      assertLease()
      if (kind !== 'reconciliation') await repo.setCursor(connectionId, cursorKind, cursor)
      if (!batch.hasMore) {
        scanComplete = true
        break
      }
    }
    if (
      !scanComplete &&
      !haltedOnFailedPage &&
      !haltedOnMissingExternalId &&
      !job.warnings.includes('SYNC_SCAN_INCOMPLETE')
    )
      job.warnings.push('SYNC_SCAN_INCOMPLETE')
    const unresolvedRaw = await repo.hasUnprocessedRawEnvelopes(
      connectionId,
      ctx.mapping?.version ?? null,
    )
    if (unresolvedRaw && !job.warnings.includes('UNRESOLVED_RAW_FAILURES'))
      job.warnings.push('UNRESOLVED_RAW_FAILURES')
    // 403 on one optional category is still a partial provider scan, never complete coverage.
    job.state =
      stats.failed > 0 ||
      !scanComplete ||
      unavailable.size > 0 ||
      unresolvedRaw ||
      haltedOnMissingExternalId
        ? 'partial'
        : 'succeeded'
    if (stats.unmappedStatuses > 0) job.warnings.push('UNMAPPED_STATUSES')
    // Provider access and a successful fetch do not make Airtable data analytics-ready.
    // Never mark its source healthy while its statuses remain unmapped.
    const airtableMappingRequired =
      connection.config?.['template'] === 'airtable' &&
      (stats.unmappedStatuses > 0 ||
        (await repo.listDataQualityIssues()).some(
          (issue) => issue.connectionId === connectionId && issue.code === 'MAPPING_REQUIRED',
        ))
    // HTTP 200 and a fresh timestamp do not imply all provider rows became canonical
    // records. A failed row, denied resource or unfinished bounded scan must be visible
    // as degraded rather than the misleading green "healthy" state.
    const incomplete = job.state === 'partial'
    const failureObservedNow =
      stats.failed > 0 ||
      unavailable.size > 0 ||
      (!scanComplete && !haltedOnFailedPage) ||
      haltedOnMissingExternalId
    const incompleteCode =
      stats.failed > 0 || unresolvedRaw
        ? 'NORMALIZATION_FAILED'
        : haltedOnMissingExternalId
          ? 'PROVIDER_SCHEMA_CHANGED'
          : [...unavailable.values()].some((u) => u.reason === 'access_denied')
            ? // The credentials work but may not read a resource: only a person can grant it.
              'RESOURCE_ACCESS_DENIED'
            : unavailable.size > 0
              ? 'RESOURCE_UNAVAILABLE'
              : 'SYNC_SCAN_INCOMPLETE'
    // Clients read both source health and the latest sync-job DTO. A partial job
    // without errorCode used to look like a successful import in job history.
    if (job.state === 'partial') job.errorCode = incompleteCode
    await updateHealth(
      repo,
      connection,
      now,
      (h) => {
        const corrected = { ...h }
        // Reset prior failures only after a complete ingest of all permitted resources.
        delete corrected.lastErrorCode
        return {
          ...corrected,
          status: airtableMappingRequired ? 'action_required' : incomplete ? 'degraded' : 'healthy',
          ...(airtableMappingRequired || incomplete
            ? {
                lastErrorCode: airtableMappingRequired ? 'MAPPING_REQUIRED' : incompleteCode,
              }
            : {}),
          lastApiSuccessAt: now().toISOString(),
          ...(kind === 'reconciliation'
            ? { lastReconciliationAt: now().toISOString() }
            : { lastIncrementalSyncAt: now().toISOString() }),
          // Do not increment the error counter on empty successful reads while an
          // older unresolved snapshot remains pending, though health stays degraded.
          errorCount: incomplete ? h.errorCount + (failureObservedNow ? 1 : 0) : 0,
        }
      },
      deps.logger,
    )
    await repo.clearDataQualityIssues(
      (i) => i.connectionId === connectionId && i.section === 'connection_health',
    )
    // Clear a normalization alarm only when no retryable/dead-lettered snapshots of this
    // mapping remain. An HTTP-success scan with skipped duplicate failures cannot erase it.
    if (!unresolvedRaw && stats.failed === 0)
      await repo.clearDataQualityIssues(
        (i) =>
          i.connectionId === connectionId &&
          i.section === 'sync_failures' &&
          i.code === 'NORMALIZATION_FAILED',
      )
    // Rows without provider IDs have no canonical/raw envelope to retry. This issue remains
    // actionable until the source schema or its ID mapping is repaired and a full page reads.
    if (haltedOnMissingExternalId)
      await repo.upsertDataQualityIssue(
        {
          section: 'connection_health',
          code: 'PROVIDER_SCHEMA_CHANGED',
          severity: 'high',
          connectionId,
          affectedMetrics: [],
          messageKey: 'dq.connection.PROVIDER_SCHEMA_CHANGED',
          messageParams: { connection: connection.displayName },
          recommendedActionKey: 'dq.action.checkSourceSettings',
        },
        now().toISOString(),
      )
    // Re-raised by every successful pass while the account keeps the resource switched off or
    // the connected user still lacks read rights on it.
    for (const [resource, { canonicalType, reason }] of unavailable)
      await repo.upsertDataQualityIssue(
        {
          section: 'connection_health',
          code: 'RESOURCE_UNAVAILABLE',
          severity: 'medium',
          connectionId,
          affectedMetrics: UNAVAILABLE_METRICS[canonicalType] ?? [],
          messageKey:
            reason === 'access_denied'
              ? 'dq.connection.RESOURCE_ACCESS_DENIED'
              : 'dq.connection.RESOURCE_UNAVAILABLE',
          messageParams: {
            connection: connection.displayName,
            resource,
            capability: CAPABILITY_FOR_TYPE[canonicalType],
          },
          recommendedActionKey:
            reason === 'access_denied'
              ? 'dq.action.grantReadAccess'
              : 'dq.action.checkSourceSettings',
        },
        now().toISOString(),
      )

    // Enrichment may rely on a complete canonical snapshot. A partial provider scan,
    // normalization failure or inaccessible resource must not be treated as success.
    if (job.state === 'succeeded' && deps.afterSuccessfulSync) {
      try {
        const latestConnection = (await repo.getConnection(connectionId)) ?? connection
        const freshCredentials = deps.reloadCredentials
          ? await deps.reloadCredentials()
          : deps.credentials
        await deps.afterSuccessfulSync({
          repo,
          connection: latestConnection,
          credentials: freshCredentials,
          ...(deps.credentialStore ? { credentialStore: deps.credentialStore } : {}),
          kind,
          job,
          ensureLease: renewLease,
        })
        await renewLease()
      } catch (error) {
        if (error instanceof SyncLeaseLostError) throw error
        deps.logger.warn('post-sync enrichment failed', {
          connectionId,
          jobId: job.id,
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  } catch (error) {
    if (error instanceof SyncLeaseLostError) throw error
    // The new holder owns the job's outcome and the connection's health from here on.
    assertLease()
    const code = isConnectorError(error) ? error.code : 'SYNC_FAILED'
    const previousCode = ((await repo.getConnection(connectionId)) ?? connection).health
      .lastErrorCode
    const outcome = classifyFailure(error, code, job.retryCount + 1, policy, now(), previousCode)
    job.state = outcome.state
    job.errorCode = code
    job.nextRetryAt = outcome.nextRetryAt
    if (outcome.retried) job.retryCount += 1
    await updateHealth(
      repo,
      connection,
      now,
      (h) => ({
        ...h,
        status: outcome.health,
        errorCount: h.errorCount + 1,
        lastErrorCode: code,
      }),
      deps.logger,
    )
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
  await heartbeat.stop()
  assertLease()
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
  // Authenticating a webhook is not the same as accepting data. A heartbeat,
  // unsupported entity or failed normalization must never become a healthy source.
  // Preserve disconnects even when an in-flight delivery finishes after removal.
  await updateHealth(
    repo,
    connection,
    now,
    (health) => {
      if (health.status === 'disconnected') return health
      const status =
        stats.failed > 0
          ? 'degraded'
          : stats.normalized > 0 &&
              (health.status === 'syncing' ||
                (health.status === 'action_required' &&
                  connection.providerKey === 'generic-webhook'))
            ? 'healthy'
            : health.status
      // An authenticated handshake, heartbeat, unsupported event or failed ingest
      // is not evidence of provider data. Preserve the last proven accepted delivery.
      return {
        ...health,
        status,
        ...(stats.normalized > 0 ? { lastWebhookAt: now().toISOString() } : {}),
      }
    },
    deps.logger,
  )
  return stats
}

async function updateHealth(
  repo: WorkspaceRepository,
  connection: Connection,
  _now: () => Date,
  update: (health: ConnectionHealth) => ConnectionHealth,
  logger?: ConnectorLogger,
) {
  const current = (await repo.getConnection(connection.id)) ?? connection
  const next = update(current.health)
  await repo.saveConnection({ ...current, health: next })
  // Every status change is logged with its cause, so «why did this source turn red» has an answer.
  if (
    logger &&
    (next.status !== current.health.status || next.lastErrorCode !== current.health.lastErrorCode)
  )
    logger.info('source health changed', {
      connectionId: connection.id,
      provider: connection.providerKey,
      from: current.health.status,
      to: next.status,
      fromCode: current.health.lastErrorCode ?? null,
      toCode: next.lastErrorCode ?? null,
    })
}

function accumulate(into: IngestStats, from: IngestStats) {
  for (const key of Object.keys(into) as Array<keyof IngestStats>) into[key] += from[key]
}
