import { randomUUID } from 'node:crypto'
import { isConnectorError } from '@aera/connector-sdk'
import type { SyncJob, SyncJobState } from '@aera/domain'
import { DEFAULT_SYNC_POLICY, SyncLeaseLostError, type WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from './runtime'

/**
 * Claims and executes due persistent sync jobs for one workspace.
 *
 * Every claimed job ends in a terminal or retryable state, even when the connector or its
 * credentials cannot be resolved. A job whose previous holders kept dying mid-run (its lease
 * expired `maxAttempts` times) is dead-lettered instead of being run again. If a lease is lost
 * to another worker, this worker leaves the job alone.
 */
export async function runDueSyncJobs(
  runtime: IntegrationRuntime,
  repo: WorkspaceRepository,
  options: { limit: number; now: () => Date; workerId?: string },
): Promise<number> {
  const policy = { ...DEFAULT_SYNC_POLICY, ...runtime.syncPolicy }
  const at = options.now()
  const leaseOwner = `${options.workerId ?? 'worker'}:${randomUUID()}`
  const jobs = await repo.claimSyncJobs({
    limit: options.limit,
    at: at.toISOString(),
    leaseUntil: new Date(at.getTime() + policy.leaseMs).toISOString(),
    leaseOwner,
  })
  const finish = (job: SyncJob, state: SyncJobState, errorCode: string, warning?: string) =>
    repo.updateLeasedSyncJob(
      {
        ...job,
        state,
        errorCode,
        warnings: warning ? [...job.warnings, warning] : job.warnings,
        finishedAt: options.now().toISOString(),
        nextRetryAt: null,
        leaseExpiresAt: null,
        leaseOwner: null,
      },
      leaseOwner,
    )
  await Promise.all(
    jobs.map(async (job) => {
      if (job.kind === 'webhook') return finish(job, 'failed', 'SYNC_FAILED', 'WEBHOOK_JOB')
      if (job.retryCount >= policy.maxAttempts)
        return finish(job, 'dead_lettered', 'SYNC_FAILED', 'ABANDONED_BY_WORKER')
      try {
        await runtime.sync(repo, job.connectionId, job.kind, job)
      } catch (error) {
        if (error instanceof SyncLeaseLostError) return
        // The connector or its credentials could not be resolved; retrying cannot fix that.
        await finish(job, 'failed', isConnectorError(error) ? error.code : 'SYNC_FAILED')
      }
      return undefined
    }),
  )
  return jobs.length
}
