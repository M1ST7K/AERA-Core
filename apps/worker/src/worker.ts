import { randomUUID } from 'node:crypto'
import type { Connection } from '@aera/domain'
import { enqueueSyncJob, type TenantStore } from '@aera/ingestion'
import {
  runDueSyncJobs,
  type CredentialRefreshEvent,
  type IntegrationRuntime,
  type SyncJobObservation,
} from '@aera/integration-runtime'
import type { TelemetryRegistry } from '@aera/telemetry'
import type { Job, JobQueue } from './queue'

export type JobHandler = (job: Job) => Promise<void>

export const JOB_TYPES = {
  incrementalSync: 'sync.incremental',
  reconciliation: 'sync.reconciliation',
} as const

export type SyncPayload = { connectionId: string }

export class SyncFailedError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'SyncFailedError'
  }
}

/** Sync job handlers. Sync outcomes that need a human (auth, mapping) are not retried. */
export function syncHandlers(runtime: IntegrationRuntime): Record<string, JobHandler> {
  const run =
    (kind: 'incremental' | 'reconciliation'): JobHandler =>
    async (job) => {
      const { connectionId } = job.payload as SyncPayload
      const repo = await runtime.store.forWorkspace(job.workspaceId)
      const { job: syncJob } = await runtime.sync(repo, connectionId, kind)
      if (syncJob.state === 'failed') throw new SyncFailedError(syncJob.errorCode ?? 'SYNC_FAILED')
    }
  return {
    [JOB_TYPES.incrementalSync]: run('incremental'),
    [JOB_TYPES.reconciliation]: run('reconciliation'),
  }
}

const syncable = (c: Connection) =>
  c.health.status !== 'disconnected' &&
  c.health.status !== 'action_required' &&
  (c.capabilities.polling || c.capabilities.incrementalSync)

/** Enqueues one incremental sync per syncable connection per interval bucket. */
export async function scheduleSyncs(
  queue: JobQueue,
  store: TenantStore,
  workspaceIds: readonly string[],
  now: number,
  intervalMs: number,
): Promise<number> {
  const bucket = Math.floor(now / intervalMs)
  let enqueued = 0
  for (const workspaceId of workspaceIds) {
    const repo = await store.forWorkspace(workspaceId)
    for (const connection of (await repo.listConnections()).filter(syncable)) {
      const before = queue.list().length
      queue.enqueue<SyncPayload>({
        type: JOB_TYPES.incrementalSync,
        workspaceId,
        payload: { connectionId: connection.id },
        idempotencyKey: `${JOB_TYPES.incrementalSync}:${connection.id}:${bucket}`,
      })
      if (queue.list().length > before) enqueued += 1
    }
  }
  return enqueued
}

export class Worker {
  constructor(
    private readonly queue: JobQueue,
    private readonly handlers: Readonly<Record<string, JobHandler>>,
    private readonly concurrency = 4,
  ) {}

  /** Processes every job that is due now. Returns the number of jobs attempted. */
  async tick(): Promise<number> {
    const jobs = this.queue.claimDue(this.concurrency)
    await Promise.all(
      jobs.map(async (job) => {
        const handler = this.handlers[job.type]
        try {
          if (!handler) throw new Error(`No handler for ${job.type}`)
          await handler(job)
          this.queue.complete(job.id)
        } catch (error) {
          this.queue.fail(job.id, error)
        }
      }),
    )
    return jobs.length
  }
}

/**
 * Persistent sync scheduler. The deterministic id makes scheduling idempotent for one interval
 * bucket even across process restarts, and a connection that still has a queued, running or
 * rate-limited incremental job gets no new one, so slow or throttled sources do not accumulate
 * a job per interval.
 */
export async function scheduleDurableSyncs(
  store: TenantStore,
  workspaceIds: readonly string[],
  now: number,
  intervalMs: number,
): Promise<number> {
  const bucket = Math.floor(now / intervalMs)
  let enqueued = 0
  const at = new Date(now).toISOString()
  for (const workspaceId of workspaceIds) {
    const repo = await store.forWorkspace(workspaceId)
    for (const connection of (await repo.listConnections()).filter(syncable)) {
      const { created } = await enqueueSyncJob(repo, {
        id: `scheduled:${connection.id}:${bucket}`,
        connectionId: connection.id,
        kind: 'incremental',
        at,
      })
      if (created) enqueued += 1
    }
  }
  return enqueued
}

/** Applies each workspace's retention policy and records destructive runs in immutable audit. */
export async function runRetention(store: TenantStore, at: Date): Promise<number> {
  let affected = 0
  const timestamp = at.toISOString()
  for (const workspaceId of await store.listWorkspaceIds()) {
    const repo = await store.forWorkspace(workspaceId)
    const result = await repo.applyRetention(timestamp)
    const deleted =
      result.rawEnvelopesDeleted + result.canonicalRecordsDeleted + result.operationalSignalsDeleted
    if (deleted === 0) continue
    affected += deleted
    await repo.appendAudit({
      id: randomUUID(),
      actorId: 'system:retention-worker',
      action: 'retention_run',
      targetType: 'workspace',
      targetId: workspaceId,
      at: timestamp,
      details: {
        rawEnvelopesDeleted: result.rawEnvelopesDeleted,
        canonicalRecordsDeleted: result.canonicalRecordsDeleted,
        operationalSignalsDeleted: result.operationalSignalsDeleted,
      },
    })
  }
  return affected
}

export function recordCredentialRefreshTelemetry(
  telemetry: TelemetryRegistry,
  event: CredentialRefreshEvent,
): void {
  telemetry.increment('aera_token_refresh_total', 1, {
    component: 'worker',
    provider: event.providerKey,
    result: event.result,
  })
  telemetry.observe('aera_token_refresh_duration_ms', event.durationMs, {
    component: 'worker',
    provider: event.providerKey,
    result: event.result,
  })
  if (event.result === 'error')
    telemetry.increment('aera_token_refresh_failures_total', 1, {
      component: 'worker',
      provider: event.providerKey,
      result: event.errorCode ?? 'TOKEN_REFRESH_FAILED',
    })
}

function recordSyncObservation(telemetry: TelemetryRegistry, event: SyncJobObservation): void {
  telemetry.increment('aera_sync_jobs_total', 1, {
    component: 'worker',
    provider: event.providerKey,
    operation: event.kind,
    result: event.state,
  })
  if (event.durationMs !== null)
    telemetry.observe('aera_sync_job_duration_ms', event.durationMs, {
      component: 'worker',
      provider: event.providerKey,
      operation: event.kind,
      result: event.state,
    })
  const durationMs = event.durationMs ?? 0
  const traceId = randomUUID().replaceAll('-', '')
  telemetry.recordSpan({
    traceId,
    spanId: traceId.slice(-16),
    parentSpanId: null,
    name: 'sync.job',
    component: 'worker',
    startedAt: new Date(Date.now() - durationMs).toISOString(),
    durationMs,
    status: event.state === 'succeeded' || event.state === 'partial' ? 'ok' : 'error',
    attributes: { operation: event.kind, status: event.state },
  })
  if (event.errorCode) {
    telemetry.increment('aera_provider_errors_total', 1, {
      component: 'worker',
      provider: event.providerKey,
      result: event.errorCode,
    })
    if (event.errorCode === 'RATE_LIMITED')
      telemetry.increment('aera_provider_rate_limits_total', 1, {
        component: 'worker',
        provider: event.providerKey,
      })
  }
}

const PENDING_JOB_STATES = ['queued', 'running', 'rate_limited'] as const

export async function collectWorkerTelemetry(
  store: TenantStore,
  telemetry: TelemetryRegistry,
  at: Date,
): Promise<void> {
  for (const metric of [
    'aera_sync_jobs_pending',
    'aera_connector_health',
    'aera_data_freshness_seconds',
  ])
    telemetry.clearGauge(metric)

  const health = new Map<string, number>()
  const pending = new Map<string, number>()
  const freshness = new Map<string, number>()
  const providers = new Set<string>()

  for (const workspaceId of await store.listWorkspaceIds()) {
    const repo = await store.forWorkspace(workspaceId)
    const [connections, jobs] = await Promise.all([repo.listConnections(), repo.listSyncJobs()])
    const providerByConnection = new Map(
      connections.map((connection) => [connection.id, connection.providerKey]),
    )
    for (const connection of connections) {
      providers.add(connection.providerKey)
      const healthKey = `${connection.providerKey}|${connection.health.status}`
      health.set(healthKey, (health.get(healthKey) ?? 0) + 1)
      if (connection.health.status === 'disconnected') continue
      const latest = [
        connection.health.lastIncrementalSyncAt,
        connection.health.lastWebhookAt,
        connection.health.lastApiSuccessAt,
        connection.health.lastReconciliationAt,
      ]
        .filter((value): value is string => value !== undefined)
        .sort()
        .at(-1)
      const anchor = latest ?? connection.createdAt
      const age = Math.max(0, (at.getTime() - Date.parse(anchor)) / 1_000)
      freshness.set(
        connection.providerKey,
        Math.max(freshness.get(connection.providerKey) ?? 0, age),
      )
    }
    for (const job of jobs) {
      if (!PENDING_JOB_STATES.includes(job.state as (typeof PENDING_JOB_STATES)[number])) continue
      const provider = providerByConnection.get(job.connectionId) ?? 'unknown'
      providers.add(provider)
      const key = `${provider}|${job.state}`
      pending.set(key, (pending.get(key) ?? 0) + 1)
    }
  }

  for (const [key, value] of health) {
    const [provider, status] = key.split('|')
    telemetry.setGauge('aera_connector_health', value, {
      component: 'worker',
      provider: provider!,
      health: status!,
    })
  }
  for (const provider of providers)
    for (const state of PENDING_JOB_STATES)
      telemetry.setGauge('aera_sync_jobs_pending', pending.get(`${provider}|${state}`) ?? 0, {
        component: 'worker',
        provider,
        result: state,
      })
  for (const [provider, seconds] of freshness)
    telemetry.setGauge('aera_data_freshness_seconds', seconds, {
      component: 'worker',
      provider,
    })
}

/**
 * Production sync worker backed by WorkspaceRepository.sync_jobs.
 * Jobs are leased/fenced, survive restarts and retry transient failures with bounded backoff.
 */
export class DurableSyncWorker {
  private inFlight = false

  constructor(
    private readonly runtime: IntegrationRuntime,
    private readonly concurrency = 4,
    private readonly now: () => Date = () => new Date(),
    private readonly workerId = 'worker',
    private readonly telemetry?: TelemetryRegistry,
  ) {}

  /** Overlapping ticks are skipped so the concurrency limit holds when a tick runs long. */
  async tick(): Promise<number> {
    if (this.inFlight) return 0
    this.inFlight = true
    try {
      let remaining = this.concurrency
      let attempted = 0
      for (const workspaceId of await this.runtime.store.listWorkspaceIds()) {
        if (remaining <= 0) break
        const repo = await this.runtime.store.forWorkspace(workspaceId)
        const claimed = await runDueSyncJobs(this.runtime, repo, {
          limit: remaining,
          now: this.now,
          workerId: this.workerId,
          ...(this.telemetry
            ? {
                onJobSettled: (event: SyncJobObservation) =>
                  recordSyncObservation(this.telemetry!, event),
              }
            : {}),
        })
        attempted += claimed
        remaining -= claimed
      }
      return attempted
    } finally {
      this.inFlight = false
    }
  }
}
