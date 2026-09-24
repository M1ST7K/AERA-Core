import { computeBackoffMs, isConnectorError } from '@aera/connector-sdk'
import { isRetryableCode, type ErrorCode, type SyncJob } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from './runtime'

/** Active workers renew this lease; after a crash another worker can reclaim the job. */
export const DEFAULT_SYNC_LEASE_MS = 30 * 60_000
export const DEFAULT_SYNC_MAX_ATTEMPTS = 5

type RunDueOptions = {
  limit: number
  now: () => Date
  leaseMs?: number
  maxAttempts?: number
  random?: () => number
}

async function persistRetry(
  repo: WorkspaceRepository,
  job: SyncJob,
  options: Required<Pick<RunDueOptions, 'maxAttempts' | 'random'>> & { now: () => Date },
): Promise<void> {
  const rateLimited = job.state === 'rate_limited'
  const retryableFailure =
    job.state === 'failed' &&
    (job.errorCode === 'SYNC_FAILED' ||
      (job.errorCode !== null && isRetryableCode(job.errorCode as ErrorCode)))
  if (!rateLimited && !retryableFailure) return

  const attempt = job.retryCount + 1
  if (attempt >= options.maxAttempts) {
    await repo.saveSyncJob({
      ...job,
      state: 'dead_lettered',
      retryCount: attempt,
      nextRetryAt: null,
      leaseExpiresAt: null,
      finishedAt: options.now().toISOString(),
    })
    return
  }

  if (rateLimited) {
    await repo.saveSyncJob({
      ...job,
      retryCount: attempt,
      leaseExpiresAt: null,
    })
    return
  }

  const delayMs = computeBackoffMs(attempt, { random: options.random })
  await repo.saveSyncJob({
    ...job,
    state: 'queued',
    retryCount: attempt,
    nextRetryAt: new Date(options.now().getTime() + delayMs).toISOString(),
    leaseExpiresAt: null,
    finishedAt: null,
  })
}

/**
 * Claims and executes due persistent sync jobs for one workspace.
 *
 * A running job owns a persistent lease and renews it while work is alive. If the process dies,
 * heartbeats stop and another worker can reclaim the job after lease expiry. Provider failures
 * are retried durably with backoff; human-action states are never blindly retried.
 */
export async function runDueSyncJobs(
  runtime: IntegrationRuntime,
  repo: WorkspaceRepository,
  options: RunDueOptions,
): Promise<number> {
  const leaseMs = options.leaseMs ?? DEFAULT_SYNC_LEASE_MS
  const maxAttempts = options.maxAttempts ?? DEFAULT_SYNC_MAX_ATTEMPTS
  const random = options.random ?? Math.random
  const at = options.now()
  const leaseUntil = new Date(at.getTime() + leaseMs).toISOString()
  const jobs = await repo.claimSyncJobs(options.limit, at.toISOString(), leaseUntil)

  await Promise.all(
    jobs.map(async (job) => {
      if (job.retryCount >= maxAttempts) {
        await repo.saveSyncJob({
          ...job,
          state: 'dead_lettered',
          leaseExpiresAt: null,
          nextRetryAt: null,
          finishedAt: options.now().toISOString(),
        })
        return
      }

      const heartbeatMs = Math.max(1_000, Math.floor(leaseMs / 3))
      const heartbeat = setInterval(() => {
        const renewedUntil = new Date(options.now().getTime() + leaseMs).toISOString()
        void repo.renewSyncJobLease(job.id, renewedUntil).catch(() => undefined)
      }, heartbeatMs)
      heartbeat.unref?.()

      try {
        if (job.kind === 'webhook') throw new Error('Webhook jobs use the webhook intake path')
        const { job: finished } = await runtime.sync(repo, job.connectionId, job.kind, job, {
          maxAttempts: 1,
        })
        await persistRetry(repo, finished, { maxAttempts, random, now: options.now })
      } catch (error) {
        const failed: SyncJob = {
          ...job,
          state: 'failed',
          leaseExpiresAt: null,
          finishedAt: options.now().toISOString(),
          errorCode: isConnectorError(error) ? error.code : 'SYNC_FAILED',
        }
        // Failures before runSync can classify a provider error (for example missing connector
        // registration or an undecryptable credential) are configuration failures. Persist them
        // as failed and require intervention instead of blindly retrying the same broken setup.
        await repo.saveSyncJob(failed)
      } finally {
        clearInterval(heartbeat)
      }
    }),
  )
  return jobs.length
}
