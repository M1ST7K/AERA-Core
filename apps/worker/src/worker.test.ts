import { ConnectorError } from '@aera/connector-sdk'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { enqueueSyncJob, MemoryTenantStore } from '@aera/ingestion'
import { IntegrationRuntime } from '@aera/integration-runtime'
import {
  DEMO_CONNECTIONS,
  DEMO_WORKSPACE_ID,
  provisionDemoWorkspace,
} from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { JobQueue } from './queue'
import {
  credentialProbeDue,
  CREDENTIAL_PROBE_INTERVAL_MS,
  syncableWorkspaces,
  claimFairWorkspaces,
  startWorkspaceIndex,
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

describe('durable worker cross-tenant fairness', () => {
  it('shares four claims across tenants before taking a second job from any tenant', async () => {
    const requests: string[] = []
    const result = await claimFairWorkspaces(['ws_a', 'ws_b'], 4, 0, async (id) => {
      requests.push(id)
      return 1
    })
    expect(result.attempted).toBe(4)
    expect(requests).toEqual(['ws_a', 'ws_b', 'ws_a', 'ws_b'])
  })

  it('rotates across more tenants than the concurrency budget on successive ticks', async () => {
    const ids = ['ws_a', 'ws_b', 'ws_c', 'ws_d', 'ws_e', 'ws_f']
    let cursor = 0
    const attempted: string[] = []
    for (let round = 0; round < 3; round += 1) {
      const result = await claimFairWorkspaces(ids, 4, cursor, async (id) => {
        attempted.push(id)
        return 1
      })
      expect(result.attempted).toBe(4)
      cursor = result.nextIndex
    }
    expect(attempted.slice(0, 6)).toEqual(ids)
    expect(new Set(attempted)).toEqual(new Set(ids))
  })

  it('skips tenants without jobs, protects overall cap and rejects invalid claim counts', async () => {
    const calls: string[] = []
    const result = await claimFairWorkspaces(['empty', 'busy'], 3, 0, async (id) => {
      calls.push(id)
      return id === 'busy' ? 1 : 0
    })
    expect(result.attempted).toBe(3)
    expect(calls.filter((id) => id === 'busy')).toHaveLength(3)
    await expect(claimFairWorkspaces(['bad'], 4, 0, async () => 2)).rejects.toThrow(
      'SYNC_CLAIM_CONTRACT_VIOLATION',
    )
  })

  it('uses a time-rotating initial tenant after restart without a durable process-local cursor', () => {
    const ids = ['a', 'b', 'c']
    expect(startWorkspaceIndex(ids, null, 0)).toBe(0)
    expect(startWorkspaceIndex(ids, null, 30_000)).toBe(1)
    expect(startWorkspaceIndex(ids, null, 60_000)).toBe(2)
    expect(startWorkspaceIndex(ids, 'b', 60_000)).toBe(1)
    expect(startWorkspaceIndex([], null, 30_000)).toBe(0)
  })
})

describe('worker sync scheduling', () => {
  it('continues Airtable reads during mapping review but does not retry authorization failures', async () => {
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore() })
    await provisionDemoWorkspace(runtime, { now: new Date('2026-11-08T12:00:00Z') })
    const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const crm = await repo.getConnection(DEMO_CONNECTIONS.crm)
    const commerce = await repo.getConnection(DEMO_CONNECTIONS.commerce)
    const booking = await repo.getConnection(DEMO_CONNECTIONS.booking)
    if (!crm || !commerce || !booking) throw new Error('Missing scheduled fixture connections')
    await repo.saveConnection({
      ...crm,
      config: { template: 'airtable' },
      health: { ...crm.health, status: 'action_required', lastErrorCode: 'MAPPING_REQUIRED' },
    })
    await repo.saveConnection({
      ...commerce,
      config: { template: 'airtable' },
      health: {
        ...commerce.health,
        status: 'action_required',
        lastErrorCode: 'AUTH_SCOPE_MISSING',
      },
    })
    await repo.saveConnection({
      ...booking,
      config: { template: 'another_provider' },
      health: { ...booking.health, status: 'action_required', lastErrorCode: 'MAPPING_REQUIRED' },
    })
    const queue = new JobQueue(() => 0)
    expect(await scheduleSyncs(queue, runtime.store, [DEMO_WORKSPACE_ID], 0, 60_000)).toBe(1)
    expect(
      queue.list().map((job) => (job.payload as { connectionId: string }).connectionId),
    ).toEqual([DEMO_CONNECTIONS.crm])
    expect(await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], 0, 60_000)).toBe(1)
    expect(
      (await repo.listSyncJobs(DEMO_CONNECTIONS.crm))
        .filter((job) => job.state === 'queued')
        .map((job) => job.connectionId),
    ).toEqual([DEMO_CONNECTIONS.crm])
    expect(
      (await repo.listSyncJobs(DEMO_CONNECTIONS.commerce)).filter((job) => job.state === 'queued'),
    ).toHaveLength(0)
    expect(
      (await repo.listSyncJobs(DEMO_CONNECTIONS.booking)).filter((job) => job.state === 'queued'),
    ).toHaveLength(0)
  })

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

  it('a rate-limited connection gets no new job per interval until its retry is done', async () => {
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore() })
    await provisionDemoWorkspace(runtime, { now: new Date() })
    const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect(await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], 0, 60_000)).toBe(3)
    const crmJob = (await repo.listSyncJobs(DEMO_CONNECTIONS.crm)).find(
      (j) => j.state === 'queued',
    )!
    await repo.saveSyncJob({
      ...crmJob,
      state: 'rate_limited',
      nextRetryAt: new Date(3_600_000).toISOString(),
    })
    for (let bucket = 1; bucket <= 10; bucket += 1)
      expect(
        await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], bucket * 60_000, 60_000),
      ).toBe(0)
    const pending = (await repo.listSyncJobs(DEMO_CONNECTIONS.crm)).filter((j) =>
      ['queued', 'running', 'rate_limited'].includes(j.state),
    )
    expect(pending.map((j) => j.id)).toEqual([crmJob.id])
  })

  it('on PostgreSQL: schedules once per bucket, executes, and reclaims jobs of a crashed worker', async () => {
    const pg = await createPgliteDb()
    try {
      const t0 = Date.parse('2026-09-20T12:00:00.000Z')
      const runtime = new IntegrationRuntime({
        store: new DrizzleTenantStore(pg.db),
        syncPolicy: { leaseMs: 60_000 },
      })
      await provisionDemoWorkspace(runtime, { now: new Date(t0) })
      const ids = await runtime.store.listWorkspaceIds()
      expect(await scheduleDurableSyncs(runtime.store, ids, t0, 60_000)).toBe(3)
      expect(await scheduleDurableSyncs(runtime.store, ids, t0 + 1, 60_000)).toBe(0)
      // Later buckets add nothing while the previous jobs are still pending.
      expect(await scheduleDurableSyncs(runtime.store, ids, t0 + 60_000, 60_000)).toBe(0)
      const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)

      // A worker claims one job and dies before finishing it.
      const [orphan] = await repo.claimSyncJobs({
        limit: 1,
        at: new Date(t0).toISOString(),
        leaseUntil: new Date(t0 + 60_000).toISOString(),
        leaseOwner: 'crashed-worker',
      })
      expect(orphan?.state).toBe('running')

      const worker = new DurableSyncWorker(runtime, 4, () => new Date(t0 + 1_000))
      expect(await worker.tick()).toBe(2)
      expect((await repo.getSyncJob(orphan!.id))?.state).toBe('running')

      // Finished connections get the next bucket's job; the orphan's connection does not.
      expect(await scheduleDurableSyncs(runtime.store, ids, t0 + 61_000, 60_000)).toBe(2)
      const pendingFor = async (connectionId: string) =>
        (await repo.listSyncJobs(connectionId)).filter((j) =>
          ['queued', 'running', 'rate_limited'].includes(j.state),
        )
      expect(await pendingFor(orphan!.connectionId)).toHaveLength(1)

      const later = new DurableSyncWorker(runtime, 4, () => new Date(t0 + 120_000))
      expect(await later.tick()).toBe(3)
      const scheduled = (await repo.listSyncJobs()).filter((j) => j.id.startsWith('scheduled:'))
      expect(scheduled).toHaveLength(5)
      expect(scheduled.every((j) => j.state === 'succeeded')).toBe(true)
      expect((await repo.getSyncJob(orphan!.id))?.retryCount).toBe(1)
    } finally {
      await pg.close()
    }
  }, 60_000)

  it('persistently retries transient failures and dead-letters after the durable limit', async () => {
    let nowMs = 0
    const runtime = new IntegrationRuntime({
      store: new MemoryTenantStore(),
      now: () => new Date(nowMs),
      syncPolicy: { maxAttempts: 2, leaseMs: 60_000, backoff: { baseMs: 1_000, random: () => 1 } },
    })
    await provisionDemoWorkspace(runtime, { now: new Date(nowMs) })
    const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const connection = (await repo.getConnection(DEMO_CONNECTIONS.crm))!
    runtime.bindConnector(DEMO_CONNECTIONS.crm, {
      ...runtime.connectorFor(connection),
      runIncrementalSync: async () => {
        throw new ConnectorError('PROVIDER_UNAVAILABLE', 'down')
      },
    })
    const { job } = await enqueueSyncJob(repo, {
      id: 'durable_retry',
      connectionId: DEMO_CONNECTIONS.crm,
      kind: 'incremental',
      at: new Date(nowMs).toISOString(),
    })
    const worker = new DurableSyncWorker(runtime, 1, () => new Date(nowMs))
    expect(await worker.tick()).toBe(1)
    expect(await repo.getSyncJob(job.id)).toMatchObject({ state: 'queued', retryCount: 1 })
    nowMs = 1_000
    expect(await worker.tick()).toBe(1)
    expect(await repo.getSyncJob(job.id)).toMatchObject({
      state: 'dead_lettered',
      retryCount: 1,
      errorCode: 'PROVIDER_UNAVAILABLE',
    })
    nowMs = 3_600_000
    expect(await worker.tick()).toBe(0)
  })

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

describe('frozen workspaces', () => {
  it('neither schedule nor run syncs', async () => {
    const allowed = async (workspaceId: string) => workspaceId !== 'ws_frozen'
    expect(await syncableWorkspaces(['ws_paid', 'ws_frozen', 'ws_trial'], allowed)).toEqual([
      'ws_paid',
      'ws_trial',
    ])
    expect(await syncableWorkspaces(['ws_any'])).toEqual(['ws_any'])
  })
})

describe('credential re-check', () => {
  const interval = 5 * 60_000
  const source = (
    lastErrorCode: string,
    status: 'action_required' | 'healthy' = 'action_required',
  ) =>
    ({
      health: { status, errorCount: 2, lastErrorCode },
      capabilities: { polling: true, incrementalSync: true },
    }) as unknown as Parameters<typeof credentialProbeDue>[0]

  it('re-checks a source stopped on refused credentials once an hour', () => {
    const due = Array.from({ length: 24 }, (_, i) => i * interval).filter((at) =>
      credentialProbeDue(source('AUTH_INVALID'), at, interval),
    )
    expect(due).toEqual([0, CREDENTIAL_PROBE_INTERVAL_MS])
  })

  it('never re-checks mapping problems, missing scopes or healthy sources this way', () => {
    expect(credentialProbeDue(source('MAPPING_REQUIRED'), 0, interval)).toBe(false)
    expect(credentialProbeDue(source('AUTH_SCOPE_MISSING'), 0, interval)).toBe(false)
    expect(credentialProbeDue(source('AUTH_INVALID', 'healthy'), 0, interval)).toBe(false)
  })
})
