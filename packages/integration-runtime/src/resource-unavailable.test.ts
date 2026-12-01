import type { ConnectorDefinition, SyncBatch } from '@aera/connector-sdk'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { enqueueSyncJob, MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID, provisionDemoWorkspace } from './demo'
import { runDueSyncJobs } from './jobs'
import { IntegrationRuntime } from './runtime'

const NOW = new Date('2026-09-20T12:00:00.000Z')
const CRM = DEMO_CONNECTIONS.crm

const STORES: ReadonlyArray<
  [string, () => Promise<{ store: TenantStore; close: () => Promise<void> }>]
> = [
  [
    'PostgreSQL (PGlite)',
    async () => {
      const pg = await createPgliteDb()
      return { store: new DrizzleTenantStore(pg.db), close: pg.close }
    },
  ],
  ['memory', async () => ({ store: new MemoryTenantStore(), close: async () => {} })],
]

describe.each(STORES)('a resource switched off in the account: %s', (_, makeStore) => {
  it('is an open issue while reported and makes its metrics unknown, not zero', async () => {
    const { store, close } = await makeStore()
    try {
      const runtime = new IntegrationRuntime({ store, now: () => NOW })
      await provisionDemoWorkspace(runtime, { now: NOW })
      const repo = await store.forWorkspace(DEMO_WORKSPACE_ID)
      const base = runtime.connectorFor((await repo.getConnection(CRM))!)
      let batch: SyncBatch = { events: [], nextCursor: 'c', hasMore: false }
      const connector: ConnectorDefinition = {
        ...base,
        runIncrementalSync: async () => batch,
      }
      runtime.bindConnector(CRM, connector)
      const sync = async (id: string) => {
        await enqueueSyncJob(repo, {
          id,
          connectionId: CRM,
          kind: 'incremental',
          at: NOW.toISOString(),
        })
        await runDueSyncJobs(runtime, repo, { limit: 10, now: () => NOW, workerId: 'w1' })
        return repo.getSyncJob(id)
      }
      const leadsMetric = async () =>
        (await analyzeWorkspace(repo, { ...defaultPeriods(NOW, 30), now: NOW })).current.metrics
          .leads

      const before = await leadsMetric()
      expect(before.value).not.toBeNull()

      batch = {
        events: [],
        nextCursor: 'c',
        hasMore: false,
        warnings: ['RESOURCE_UNAVAILABLE'],
        unavailable: [{ providerEntityType: 'leads', canonicalType: 'lead' }],
      }
      const job = await sync('job-off')
      // A scan that skipped a resource is partial, with the reason as its error code.
      expect(job?.state).toBe('partial')
      expect(job?.errorCode).toBe('RESOURCE_UNAVAILABLE')
      expect(job?.warnings).toContain('RESOURCE_UNAVAILABLE')
      const issues = (await repo.listDataQualityIssues()).filter(
        (i) => i.code === 'RESOURCE_UNAVAILABLE',
      )
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({
        connectionId: CRM,
        section: 'connection_health',
        affectedMetrics: ['leads', 'qualified_leads'],
        messageParams: { resource: 'leads', capability: 'leads' },
      })
      const off = await leadsMetric()
      expect(off.value).toBeNull()
      expect(off.availability).toBe('unavailable')
      expect((await repo.getConnection(CRM))?.capabilities.leads).toBe(true)

      batch = { events: [], nextCursor: 'c', hasMore: false }
      await sync('job-on')
      expect(
        (await repo.listDataQualityIssues()).some((i) => i.code === 'RESOURCE_UNAVAILABLE'),
      ).toBe(false)
      expect((await leadsMetric()).value).toEqual(before.value)
    } finally {
      await close()
    }
  }, 60_000)

  it('a resource refused for missing read rights says so and is unknown, not zero', async () => {
    const { store, close } = await makeStore()
    try {
      const runtime = new IntegrationRuntime({ store, now: () => NOW })
      await provisionDemoWorkspace(runtime, { now: NOW })
      const repo = await store.forWorkspace(DEMO_WORKSPACE_ID)
      const base = runtime.connectorFor((await repo.getConnection(CRM))!)
      runtime.bindConnector(CRM, {
        ...base,
        runIncrementalSync: async () => ({
          events: [],
          nextCursor: 'c',
          hasMore: false,
          warnings: ['RESOURCE_ACCESS_DENIED'],
          unavailable: [
            { providerEntityType: 'leads', canonicalType: 'lead', reason: 'access_denied' },
          ],
        }),
      })
      await enqueueSyncJob(repo, {
        id: 'job-denied',
        connectionId: CRM,
        kind: 'incremental',
        at: NOW.toISOString(),
      })
      await runDueSyncJobs(runtime, repo, { limit: 10, now: () => NOW, workerId: 'w1' })
      const job = await repo.getSyncJob('job-denied')
      expect(job?.state).toBe('partial')
      // Job and source health name the missing rights; the data-quality issue stays per resource.
      expect(job?.errorCode).toBe('RESOURCE_ACCESS_DENIED')
      expect(job?.warnings).toContain('RESOURCE_ACCESS_DENIED')
      expect((await repo.getConnection(CRM))?.health).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'RESOURCE_ACCESS_DENIED',
      })
      const issues = (await repo.listDataQualityIssues()).filter(
        (i) => i.code === 'RESOURCE_UNAVAILABLE',
      )
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({
        messageKey: 'dq.connection.RESOURCE_ACCESS_DENIED',
        recommendedActionKey: 'dq.action.grantReadAccess',
        affectedMetrics: ['leads', 'qualified_leads'],
      })
      const metric = (await analyzeWorkspace(repo, { ...defaultPeriods(NOW, 30), now: NOW }))
        .current.metrics.leads
      expect(metric.value).toBeNull()
    } finally {
      await close()
    }
  }, 60_000)
})
