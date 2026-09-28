import { randomUUID } from 'node:crypto'
import { isConnectorError } from '@aera/connector-sdk'
import type { SyncJob, SyncJobKind, SyncJobState } from '@aera/domain'
import { DEFAULT_SYNC_POLICY, SyncLeaseLostError, type WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from './runtime'

export type SyncJobObservation = {
  providerKey: string
  kind: Exclude<SyncJobKind, 'webhook'>
  state: SyncJobState
  durationMs: number | null
  errorCode: string | null
}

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
  options: {
    limit: number
    now: () => Date
    workerId?: string
    onJobSettled?: (event: SyncJobObservation) => void
  },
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
  const emit = async (job: SyncJob) => {
    if (job.kind === 'webhook') return
    const connection = await repo.getConnection(job.connectionId)
    options.onJobSettled?.({
      providerKey: connection?.providerKey ?? 'unknown',
      kind: job.kind,
      state: job.state,
      durationMs: job.durationMs,
      errorCode: job.errorCode,
    })
  }
  const finish = async (
    job: SyncJob,
    state: SyncJobState,
    errorCode: string,
    warning?: string,
  ): Promise<SyncJob> => {
    const finishedAt = options.now()
    const finalJob: SyncJob = {
      ...job,
      state,
      errorCode,
      warnings: warning ? [...job.warnings, warning] : job.warnings,
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - new Date(job.startedAt).getTime()),
      nextRetryAt: null,
      leaseExpiresAt: null,
      leaseOwner: null,
    }
    await repo.updateLeasedSyncJob(finalJob, leaseOwner)
    return finalJob
  }

  await Promise.all(
    jobs.map(async (job) => {
      if (job.kind === 'webhook') {
        await finish(job, 'failed', 'SYNC_FAILED', 'WEBHOOK_JOB')
        return
      }
      if (job.retryCount >= policy.maxAttempts) {
        const finalJob = await finish(job, 'dead_lettered', 'SYNC_FAILED', 'ABANDONED_BY_WORKER')
        await emit(finalJob)
        return
      }
      try {
        const outcome = await runtime.sync(repo, job.connectionId, job.kind, job)
        await emit(outcome.job)
      } catch (error) {
        if (error instanceof SyncLeaseLostError) return
        // The connector or its credentials could not be resolved; retrying cannot fix that.
        const finalJob = await finish(
          job,
          'failed',
          isConnectorError(error) ? error.code : 'SYNC_FAILED',
        )
        await emit(finalJob)
      }
    }),
  )
  return jobs.length
}
