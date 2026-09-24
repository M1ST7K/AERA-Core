import { isConnectorError } from '@aera/connector-sdk'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from './runtime'

/** A job running longer than this is assumed abandoned by a crashed worker and is reclaimed. */
export const DEFAULT_SYNC_LEASE_MS = 30 * 60_000

/**
 * Claims and executes due persistent sync jobs for one workspace. Every claimed job ends in a
 * terminal or retryable state, even when the connector or its credentials cannot be resolved.
 */
export async function runDueSyncJobs(
  runtime: IntegrationRuntime,
  repo: WorkspaceRepository,
  options: { limit: number; now: () => Date; leaseMs?: number },
): Promise<number> {
  const at = options.now()
  const staleRunningBefore = new Date(
    at.getTime() - (options.leaseMs ?? DEFAULT_SYNC_LEASE_MS),
  ).toISOString()
  const jobs = await repo.claimSyncJobs(options.limit, at.toISOString(), staleRunningBefore)
  await Promise.all(
    jobs.map(async (job) => {
      try {
        if (job.kind === 'webhook') throw new Error('Webhook jobs use the webhook intake path')
        await runtime.sync(repo, job.connectionId, job.kind, job)
      } catch (error) {
        await repo.saveSyncJob({
          ...job,
          state: 'failed',
          finishedAt: options.now().toISOString(),
          errorCode: isConnectorError(error) ? error.code : 'SYNC_FAILED',
        })
      }
    }),
  )
  return jobs.length
}
