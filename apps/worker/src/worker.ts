import type { Connection } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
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
