import type { Connection } from '@aera/domain'
import { enqueueSyncJob, type TenantStore } from '@aera/ingestion'
import { runDueSyncJobs, type IntegrationRuntime } from '@aera/integration-runtime'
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

/**
 * Mapping problems are not authorization failures. Airtable can keep fetching authorized
 * records while the owner classifies statuses/columns; otherwise a MAPPING_REQUIRED source
 * is excluded from every scheduler tick and becomes permanently stale.
 * Keep every other action_required reason (expired/revoked/scoped credentials, etc.) stopped.
 * Explicit connection pauses are checked separately by both schedulers.
 */
export const syncable = (c: Connection) =>
  c.health.status !== 'disconnected' &&
  (c.health.status !== 'action_required' ||
    (c.config?.['template'] === 'airtable' && c.health.lastErrorCode === 'MAPPING_REQUIRED')) &&
  (c.capabilities.polling || c.capabilities.incrementalSync)

/** How often a source stopped on refused credentials is re-checked by itself. */
export const CREDENTIAL_PROBE_INTERVAL_MS = 60 * 60_000

const REFUSED_CREDENTIALS = new Set(['AUTH_INVALID', 'AUTH_EXPIRED', 'AUTH_REVOKED'])

/**
 * A source stopped on refused credentials is re-checked once an hour, so a provider-side
 * incident that refused valid credentials heals without the owner reconnecting. A refusal that
 * repeats keeps it stopped; one successful read returns it to healthy.
 */
export function credentialProbeDue(c: Connection, now: number, intervalMs: number): boolean {
  if (c.health.status !== 'action_required') return false
  if (!REFUSED_CREDENTIALS.has(c.health.lastErrorCode ?? '')) return false
  if (!(c.capabilities.polling || c.capabilities.incrementalSync)) return false
  const every = Math.max(1, Math.round(CREDENTIAL_PROBE_INTERVAL_MS / intervalMs))
  return Math.floor(now / intervalMs) % every === 0
}

const scheduledNow = (c: Connection, now: number, intervalMs: number) =>
  syncable(c) || credentialProbeDue(c, now, intervalMs)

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
    const paused = new Set((await repo.listConnectionPauses()).map((p) => p.connectionId))
    for (const connection of (await repo.listConnections()).filter(
      (c) => scheduledNow(c, now, intervalMs) && !paused.has(c.id),
    )) {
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
    const paused = new Set((await repo.listConnectionPauses()).map((p) => p.connectionId))
    for (const connection of (await repo.listConnections()).filter(
      (c) => scheduledNow(c, now, intervalMs) && !paused.has(c.id),
    )) {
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

/**
 * Production sync worker backed by WorkspaceRepository.sync_jobs.
 *
 * Jobs are claimed atomically under a persisted lease, renewed while the sync makes progress.
 * A job survives restart; if this worker dies mid-run, another reclaims it once the lease
 * expires. Transient failures are retried with backoff and dead-lettered after the policy's
 * attempts; auth and mapping failures wait for a person. The in-memory JobQueue is only for
 * generic retry unit tests, not the production sync queue.
 */
/** Decides whether a workspace may sync now (false for a workspace frozen after its trial). */
export type SyncAllowed = (workspaceId: string) => Promise<boolean>

/** Workspaces that may sync now; every workspace when no policy is given. */
export async function syncableWorkspaces(
  workspaceIds: readonly string[],
  allowed?: SyncAllowed,
): Promise<string[]> {
  if (!allowed) return [...workspaceIds]
  const decisions = await Promise.all(workspaceIds.map((id) => allowed(id)))
  return workspaceIds.filter((_, index) => decisions[index])
}

/** Fair start position across restarts, even when a process loses its in-memory cursor. */
export function startWorkspaceIndex(ids: readonly string[], cursor: string | null, nowMs: number) {
  if (ids.length === 0) return 0
  if (cursor) {
    const existing = ids.indexOf(cursor)
    if (existing >= 0) return existing
  }
  // An unattended restart must not permanently privilege the lexically first workspace.
  return Math.floor(Math.max(0, nowMs) / 30_000) % ids.length
}

/**
 * Global bound with one claimed job per tenant in each pass. The returned next index
 * is the first tenant not given a turn on the previous pass.
 */
export async function claimFairWorkspaces(
  ids: readonly string[],
  limit: number,
  start: number,
  claimOne: (workspaceId: string) => Promise<number>,
): Promise<{ attempted: number; nextIndex: number }> {
  if (ids.length === 0 || limit <= 0) return { attempted: 0, nextIndex: 0 }
  let index = start % ids.length
  let attempted = 0
  while (attempted < limit) {
    let claimedInRound = 0
    for (let visited = 0; visited < ids.length && attempted < limit; visited += 1) {
      const workspaceId = ids[index]!
      index = (index + 1) % ids.length
      const claimed = await claimOne(workspaceId)
      if (!Number.isInteger(claimed) || claimed < 0 || claimed > 1)
        throw new Error('SYNC_CLAIM_CONTRACT_VIOLATION')
      claimedInRound += claimed
      attempted += claimed
    }
    if (claimedInRound === 0) break
  }
  return { attempted, nextIndex: index }
}

export class DurableSyncWorker {
  private inFlight = false
  private nextWorkspaceId: string | null = null

  constructor(
    private readonly runtime: IntegrationRuntime,
    private readonly concurrency = 4,
    private readonly now: () => Date = () => new Date(),
    private readonly workerId = 'worker',
    private readonly allowed?: SyncAllowed,
  ) {}

  /**
   * Visit tenants round-robin with at most one claim per tenant per round.
   * The previous implementation gave an entire four-job budget to the first lexical
   * workspace on every tick and could starve every later workspace indefinitely.
   * Persisted job leases still enforce exact ownership across workers/restarts.
   */
  async tick(): Promise<number> {
    if (this.inFlight) return 0
    this.inFlight = true
    try {
      const ids = await syncableWorkspaces(
        await this.runtime.store.listWorkspaceIds(),
        this.allowed,
      )
      const start = startWorkspaceIndex(ids, this.nextWorkspaceId, this.now().getTime())
      const { attempted, nextIndex } = await claimFairWorkspaces(
        ids,
        this.concurrency,
        start,
        async (workspaceId) => {
          const repo = await this.runtime.store.forWorkspace(workspaceId)
          return runDueSyncJobs(this.runtime, repo, {
            limit: 1,
            now: this.now,
            workerId: this.workerId,
          })
        },
      )
      this.nextWorkspaceId = ids[nextIndex] ?? null
      return attempted
    } finally {
      this.inFlight = false
    }
  }
}
