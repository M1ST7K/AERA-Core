import { ConnectorError } from '@aera/connector-sdk'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { MemoryTenantStore } from '@aera/ingestion'
import {
  DEMO_CONNECTIONS,
  DEMO_WORKSPACE_ID,
  IntegrationRuntime,
  provisionDemoWorkspace,
} from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { JobQueue } from './queue'
import {
  DurableSyncWorker,
  JOB_TYPES,
  scheduleDurableSyncs,
  scheduleSyncs,
  syncHandlers,
  Worker,
} from './worker'

const noJitter = { random: () => 1, baseMs: 1_000 }

describe('worker queue', () => {
  it('deduplicates pending jobs by idempotency key', () => {
    const q = new JobQueue(() => 0)
    const a = q.enqueue({ type: 't', workspaceId: 'w', payload: {}, idempotencyKey: 'k' })
    const b = q.enqueue({ type: 't', workspaceId: 'w', payload: {}, idempotencyKey: 'k' })
    expect(a.id).toBe(b.id)
    expect(q.list()).toHaveLength(1)
  })

  it('retries retryable errors with backoff, then dead-letters', async () => {
    let t = 0
    const q = new JobQueue(() => t, noJitter)
    const job = q.enqueue({
      type: 'flaky',
      workspaceId: 'w',
      payload: {},
      idempotencyKey: 'k',
      maxAttempts: 3,
    })
    const worker = new Worker(q, {
      flaky: async () => {
        throw new ConnectorError('PROVIDER_UNAVAILABLE', 'down')
      },
    })
    await worker.tick()
    expect(q.list('queued')[0]?.runAt).toBe(1_000)
    expect(await worker.tick()).toBe(0)
    t = 1_000
    await worker.tick()
    t = 10_000
    await worker.tick()
    expect(q.list('dead_lettered').map((j) => j.id)).toEqual([job.id])
    expect(q.list('dead_lettered')[0]?.lastError).toBe('PROVIDER_UNAVAILABLE')
    q.replay(job.id)
    expect(q.list('queued')).toHaveLength(1)
  })

  it('does not retry errors that need a human', async () => {
    const q = new JobQueue(() => 0)
    q.enqueue({ type: 'auth', workspaceId: 'w', payload: {}, idempotencyKey: 'k' })
    await new Worker(q, {
      auth: async () => {
        throw new ConnectorError('AUTH_EXPIRED', 'expired')
      },
    }).tick()
    expect(q.stats().failed).toBe(1)
  })
})

describe('worker sync scheduling', () => {
  it('durably schedules sync jobs and a restarted worker can claim and run them', async () => {
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore() })
    await provisionDemoWorkspace(runtime, { now: new Date() })
    const first = await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], 0, 60_000)
    const again = await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], 1, 60_000)
    expect(first).toBe(3)
    expect(again).toBe(0)
    const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect((await repo.listSyncJobs()).filter((j) => j.state === 'queued')).toHaveLength(3)
    const restartedWorker = new DurableSyncWorker(runtime, 4, () => new Date(2))
    expect(await restartedWorker.tick()).toBe(3)
    expect(
      (await repo.listSyncJobs()).filter((j) => j.state === 'succeeded').length,
    ).toBeGreaterThanOrEqual(3)
  })

  it('on PostgreSQL: schedules once per bucket, executes, and reclaims jobs of a crashed worker', async () => {
    const pg = await createPgliteDb()
    try {
      const t0 = Date.parse('2026-09-20T12:00:00.000Z')
      const runtime = new IntegrationRuntime({ store: new DrizzleTenantStore(pg.db) })
      await provisionDemoWorkspace(runtime, { now: new Date(t0) })
      const ids = await runtime.store.listWorkspaceIds()
      expect(await scheduleDurableSyncs(runtime.store, ids, t0, 60_000)).toBe(3)
      expect(await scheduleDurableSyncs(runtime.store, ids, t0 + 1, 60_000)).toBe(0)
      const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)

      // A worker claims one job and dies before finishing it.
      const [orphan] = await repo.claimSyncJobs(1, new Date(t0).toISOString())
      expect(orphan?.state).toBe('running')

      const worker = new DurableSyncWorker(runtime, 4, () => new Date(t0 + 1_000), 60_000)
      expect(await worker.tick()).toBe(2)
      expect((await repo.getSyncJob(orphan!.id))?.state).toBe('running')

      const later = new DurableSyncWorker(runtime, 4, () => new Date(t0 + 120_000), 60_000)
      expect(await later.tick()).toBe(1)
      const scheduled = (await repo.listSyncJobs()).filter((j) => j.id.startsWith('scheduled:'))
      expect(scheduled.map((j) => j.state)).toEqual(['succeeded', 'succeeded', 'succeeded'])
    } finally {
      await pg.close()
    }
  }, 60_000)

  it('keeps the generic in-memory queue contract for non-sync unit jobs', async () => {
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore() })
    await provisionDemoWorkspace(runtime, { now: new Date() })
    const q = new JobQueue(() => Date.now())
    const first = await scheduleSyncs(q, runtime.store, [DEMO_WORKSPACE_ID], 0, 60_000)
    const again = await scheduleSyncs(q, runtime.store, [DEMO_WORKSPACE_ID], 1, 60_000)
    expect(first).toBe(3)
    expect(again).toBe(0)
    expect(q.list().every((j) => j.type === JOB_TYPES.incrementalSync)).toBe(true)
    expect(q.list().map((j) => (j.payload as { connectionId: string }).connectionId)).not.toContain(
      DEMO_CONNECTIONS.tracking,
    )
    await new Worker(q, syncHandlers(runtime)).tick()
    expect(q.stats().succeeded).toBe(3)
  })
})
