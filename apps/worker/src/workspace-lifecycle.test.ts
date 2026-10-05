import { enqueueSyncJob, MemoryTenantStore } from '@aera/ingestion'
import { IntegrationRuntime } from '@aera/integration-runtime'
import {
  DEMO_CONNECTIONS,
  DEMO_WORKSPACE_ID,
  provisionDemoWorkspace,
} from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { DurableSyncWorker, scheduleDurableSyncs } from './worker'

async function fixture() {
  const runtime = new IntegrationRuntime({ store: new MemoryTenantStore() })
  await provisionDemoWorkspace(runtime, { now: new Date('2026-10-05T15:00:00.000Z') })
  return { runtime, repo: await runtime.store.forWorkspace(DEMO_WORKSPACE_ID) }
}

describe('worker workspace lifecycle fencing', () => {
  it.each(['suspended', 'deleted'] as const)(
    'does not schedule new sync jobs for a %s workspace',
    async (status) => {
      const { runtime, repo } = await fixture()
      await runtime.store.setWorkspaceStatus(DEMO_WORKSPACE_ID, status)

      expect(
        await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], Date.now(), 60_000),
      ).toBe(0)
      expect(await repo.listSyncJobs()).toEqual([])
    },
  )

  it.each(['suspended', 'deleted'] as const)(
    'does not claim already queued work after the workspace becomes %s',
    async (status) => {
      const { runtime, repo } = await fixture()
      await enqueueSyncJob(repo, {
        id: `queued_before_${status}`,
        connectionId: DEMO_CONNECTIONS.crm,
        kind: 'incremental',
        at: '2026-10-05T15:00:00.000Z',
      })
      await runtime.store.setWorkspaceStatus(DEMO_WORKSPACE_ID, status)

      const worker = new DurableSyncWorker(runtime, 4, () => new Date('2026-10-05T15:01:00.000Z'))
      expect(await worker.tick()).toBe(0)
      expect(await repo.getSyncJob(`queued_before_${status}`)).toMatchObject({ state: 'queued' })
    },
  )
})
