import { buildDemoDataset, createMockCrmConnector } from '@aera/connector-mock'
import { createPgliteDb, DrizzleTenantStore, type PgliteDb } from '@aera/db'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods, type WorkspaceAnalysis } from '@aera/semantic-layer'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ConnectorRegistry } from './registry'
import { CredentialVault } from './vault'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID, provisionDemoWorkspace } from './demo'
import { IntegrationRuntime } from './runtime'

const NOW = new Date('2026-09-20T12:00:00.000Z')
const KEY = Buffer.alloc(32, 7).toString('base64')

async function provisionAndAnalyze(store: TenantStore): Promise<WorkspaceAnalysis> {
  const runtime = new IntegrationRuntime({
    store,
    vault: new CredentialVault({ keyBase64: KEY }),
    now: () => NOW,
  })
  await provisionDemoWorkspace(runtime, { now: NOW })
  const repo = await store.forWorkspace(DEMO_WORKSPACE_ID)
  return analyzeWorkspace(repo, { ...defaultPeriods(NOW, 30), now: NOW })
}

const summarize = (a: WorkspaceAnalysis) => ({
  metrics: Object.fromEntries(
    Object.entries(a.current.metrics).map(([k, m]) => [k, [m.value, m.trust, m.availability]]),
  ),
  comparison: Object.fromEntries(
    Object.entries(a.comparison.metrics).map(([k, m]) => [k, m.value]),
  ),
  funnel: a.current.funnel,
  sources: a.current.sources,
  issues: a.dataQuality.issues.map((i) => `${i.code}:${i.messageKey}:${i.severity}`).sort(),
  insights: a.insights.map((i) => `${i.type}:${i.severity}`).sort(),
  connections: a.connections.map((c) => [c.id, c.health.status]),
})

let pg: { db: PgliteDb; close: () => Promise<void> }
let memory: WorkspaceAnalysis
let postgres: WorkspaceAnalysis
let pgStore: DrizzleTenantStore

beforeAll(async () => {
  pg = await createPgliteDb()
  pgStore = new DrizzleTenantStore(pg.db)
  memory = await provisionAndAnalyze(new MemoryTenantStore())
  postgres = await provisionAndAnalyze(pgStore)
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('Postgres tenant store (PGlite)', () => {
  it('produces exactly the same analysis as the in-memory store', () => {
    expect(summarize(postgres)).toEqual(summarize(memory))
    expect(postgres.current.metrics.verified_paid_revenue.value).toBeGreaterThan(0)
  })

  it('membership is resolved from the database', async () => {
    expect(await pgStore.listMemberships('user_demo_owner')).toEqual([
      { workspaceId: DEMO_WORKSPACE_ID, userId: 'user_demo_owner', role: 'owner' },
    ])
    expect(await pgStore.listMemberships('someone_else')).toEqual([])
  })

  it('rejects cross-workspace writes through a bound repository', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const connection = (await repo.getConnection(DEMO_CONNECTIONS.crm))!
    await expect(repo.saveConnection({ ...connection, workspaceId: 'ws_other' })).rejects.toThrow(
      /Cross-workspace/,
    )
  })

  it('a second workspace sees none of the demo data', async () => {
    await pgStore.createWorkspace({
      ...(await (await pgStore.forWorkspace(DEMO_WORKSPACE_ID)).getWorkspace()),
      id: 'ws_empty',
      isDemo: false,
    })
    const repo = await pgStore.forWorkspace('ws_empty')
    expect(await repo.listRecords()).toEqual([])
    expect(await repo.listConnections()).toEqual([])
    expect(await repo.getConnection(DEMO_CONNECTIONS.crm)).toBeUndefined()
  })

  it('the audit log and mapping versions are append-only in the database', async () => {
    const dbError = async (statement: ReturnType<typeof sql>) => {
      try {
        await pg.db.execute(statement)
        return 'no error'
      } catch (err) {
        return String((err as { cause?: Error }).cause?.message ?? err)
      }
    }
    expect(await dbError(sql`UPDATE audit_log SET actor_id = 'x'`)).toMatch(/append-only/)
    expect(await dbError(sql`DELETE FROM audit_log`)).toMatch(/append-only/)
    expect(await dbError(sql`UPDATE mapping_profiles SET version = 99`)).toMatch(/append-only/)
  })



  it('creates FK-bound encrypted credentials only after the connection exists', async () => {
    const workspace = {
      ...(await (await pgStore.forWorkspace(DEMO_WORKSPACE_ID)).getWorkspace()),
      id: 'ws_connection_create',
      name: 'Connection create',
      isDemo: false,
    }
    await pgStore.createWorkspace(workspace)
    const repo = await pgStore.forWorkspace(workspace.id)
    const dataset = buildDemoDataset({ now: NOW })
    const runtime = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    const connection = await runtime.addConnection(repo, {
      id: 'conn_new',
      connector: createMockCrmConnector(dataset.crm),
      displayName: 'New source',
      credentials: { accessToken: 'secret-token', webhookSecret: dataset.crm.webhookSecret },
      actorId: 'owner',
    })
    expect((await repo.getConnection(connection.id))?.id).toBe('conn_new')
    const raw = await repo.getCredential(connection.id)
    expect(raw?.ciphertext).toBeTruthy()
    expect(JSON.stringify(raw)).not.toContain('secret-token')
  })

  it('rolls back a just-created connection when credential persistence fails', async () => {
    const workspace = {
      ...(await (await pgStore.forWorkspace(DEMO_WORKSPACE_ID)).getWorkspace()),
      id: 'ws_connection_rollback',
      name: 'Connection rollback',
      isDemo: false,
    }
    await pgStore.createWorkspace(workspace)
    const repo = await pgStore.forWorkspace(workspace.id)
    const dataset = buildDemoDataset({ now: NOW })
    class FailingVault extends CredentialVault {
      override async put(..._args: Parameters<CredentialVault['put']>): Promise<void> {
        throw new Error('simulated secret-store failure')
      }
    }
    const runtime = new IntegrationRuntime({
      store: pgStore,
      vault: new FailingVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expect(
      runtime.addConnection(repo, {
        id: 'conn_should_rollback',
        connector: createMockCrmConnector(dataset.crm),
        displayName: 'Broken source',
        credentials: { accessToken: 'secret-token' },
        actorId: 'owner',
      }),
    ).rejects.toThrow(/secret-store failure/)
    expect(await repo.getConnection('conn_should_rollback')).toBeUndefined()
    expect(await repo.getCredential('conn_should_rollback')).toBeUndefined()
  })

  it('survives a runtime restart: credentials persist and registry rebuilds the connector', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const before = (await repo.listRecords()).length
    const crm = buildDemoDataset({ now: NOW }).crm
    const registry = new ConnectorRegistry().register('mock-crm', () => createMockCrmConnector(crm))
    const restarted = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: KEY }),
      resolver: registry.resolve,
      now: () => NOW,
    })
    const raw = await restarted.vault.raw(repo, {
      workspaceId: DEMO_WORKSPACE_ID,
      connectionId: DEMO_CONNECTIONS.crm,
    })
    expect(raw?.ciphertext).toBeTruthy()
    expect(JSON.stringify(raw)).not.toContain('demo-token')
    const { job } = await restarted.sync(repo, DEMO_CONNECTIONS.crm, 'reconciliation')
    expect(job.state).toBe('succeeded')
    expect((await repo.listRecords()).length).toBe(before)
  })
})
