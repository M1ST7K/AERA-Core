import { ConnectorError } from '@aera/connector-sdk'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { enqueueSyncJob, MemoryTenantStore } from '@aera/ingestion'
import { IntegrationRuntime } from '@aera/integration-runtime'
import { TelemetryRegistry } from '@aera/telemetry'
import {
  DEMO_CONNECTIONS,
  DEMO_WORKSPACE_ID,
  provisionDemoWorkspace,
} from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { JobQueue } from './queue'
import {
  collectWorkerTelemetry,
  DurableSyncWorker,
  JOB_TYPES,
  recordCredentialRefreshTelemetry,
  runRetention,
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

  it('emits aggregate sync, queue, freshness and connector-health telemetry without tenant labels', async () => {
    const telemetry = new TelemetryRegistry()
    const at = new Date('2026-09-28T12:00:00.000Z')
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore(), now: () => at })
    await provisionDemoWorkspace(runtime, { now: at })
    await scheduleDurableSyncs(runtime.store, [DEMO_WORKSPACE_ID], at.getTime(), 60_000)
    await collectWorkerTelemetry(runtime.store, telemetry, at)
    expect(telemetry.renderPrometheus()).toContain('aera_sync_jobs_pending')

    const worker = new DurableSyncWorker(
      runtime,
      4,
      () => new Date(at.getTime() + 1_000),
      'telemetry-worker',
      telemetry,
    )
    expect(await worker.tick()).toBe(3)
    await collectWorkerTelemetry(runtime.store, telemetry, new Date(at.getTime() + 2_000))

    const output = telemetry.renderPrometheus()
    expect(output).toContain('aera_sync_jobs_total')
    expect(output).toContain('aera_sync_job_duration_ms_count')
    expect(output).toContain('aera_connector_health')
    expect(output).toContain('aera_data_freshness_seconds')
    expect(output).not.toContain(DEMO_WORKSPACE_ID)
    expect(output).not.toContain(DEMO_CONNECTIONS.crm)
    expect(telemetry.snapshot().recentSpans.some((span) => span.name === 'sync.job')).toBe(true)

    recordCredentialRefreshTelemetry(telemetry, {
      providerKey: 'hubspot',
      result: 'error',
      durationMs: 17,
      errorCode: 'AUTH_REVOKED',
    })
    expect(telemetry.renderPrometheus()).toContain('aera_token_refresh_failures_total')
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

  it('applies persisted retention on PostgreSQL and preserves the audit trail', async () => {
    const pg = await createPgliteDb()
    try {
      const t0 = Date.parse('2025-01-01T00:00:00.000Z')
      const runtime = new IntegrationRuntime({ store: new DrizzleTenantStore(pg.db) })
      await provisionDemoWorkspace(runtime, { now: new Date(t0) })
      const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
      await repo.saveRetentionPolicy({
        workspaceId: DEMO_WORKSPACE_ID,
        rawEnvelopeDays: 30,
        canonicalRecordDays: 30,
        operationalSignalDays: 30,
        updatedBy: 'owner',
        updatedAt: new Date(t0).toISOString(),
      })
      expect((await repo.listRecords()).length).toBeGreaterThan(0)
      const auditBefore = (await repo.listAudit()).length

      const deleted = await runRetention(runtime.store, new Date(t0 + 400 * 86_400_000))
      expect(deleted).toBeGreaterThan(0)
      expect(await repo.listRecords()).toHaveLength(0)
      const audit = await repo.listAudit()
      expect(audit.length).toBe(auditBefore + 1)
      expect(
        audit.some(
          (entry) =>
            entry.actorId === 'system:retention-worker' && entry.action === 'retention_run',
        ),
      ).toBe(true)

      const auditAfterRetention = audit.length
      const privacyDeleted = await repo.deleteProviderDerivedData(
        new Date(t0 + 401 * 86_400_000).toISOString(),
      )
      expect(privacyDeleted.connectionsDeleted).toBeGreaterThan(0)
      expect(await repo.listConnections()).toHaveLength(0)
      expect((await repo.listAudit()).length).toBe(auditAfterRetention)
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
