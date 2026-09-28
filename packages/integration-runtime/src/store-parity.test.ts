import {
  buildDemoDataset,
  createMockBookingConnector,
  createMockCommerceConnector,
  createMockCrmConnector,
} from '@aera/connector-mock'
import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import { createPgliteDb, DrizzleTenantStore, type PgliteDb } from '@aera/db'
import { EntitlementError, MVP_ENTITLEMENTS, type Investigation, type SyncJob } from '@aera/domain'
import {
  ConnectionUpdateError,
  enqueueSyncJob,
  MemoryTenantStore,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods, type WorkspaceAnalysis } from '@aera/semantic-layer'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ConnectorRegistry } from './registry'
import { CredentialVault } from './vault'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID, provisionDemoWorkspace } from './demo'
import { runDueSyncJobs } from './jobs'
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

/** Counts rows across all tenants, bypassing the workspace-scoped repository. */
async function rowCounts(connectionId: string) {
  const count = async (table: 'connections' | 'connector_credentials', column: string) => {
    const result = (await pg.db.execute(
      sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(column)} = ${connectionId}`,
    )) as unknown as { rows: Array<{ n: number }> }
    return result.rows[0]?.n ?? -1
  }
  const audits = (await pg.db.execute(
    sql`select count(*)::int as n from audit_log where target_id = ${connectionId} and action = 'connection_created'`,
  )) as unknown as { rows: Array<{ n: number }> }
  return {
    connections: await count('connections', 'id'),
    credentials: await count('connector_credentials', 'connection_id'),
    audits: audits.rows[0]?.n ?? -1,
  }
}

async function newWorkspace(id: string, name: string) {
  const workspace = {
    ...(await (await pgStore.forWorkspace(DEMO_WORKSPACE_ID)).getWorkspace()),
    id,
    name,
    isDemo: false,
  }
  await pgStore.createWorkspace(workspace)
  return pgStore.forWorkspace(workspace.id)
}

type CreationCounts = {
  business: number
  connections: number
  credentials: number
  audits: number
}

async function workspaceCreationCounts(workspaceId: string): Promise<CreationCounts> {
  const n = async (statement: ReturnType<typeof sql>) => {
    const result = (await pg.db.execute(statement)) as unknown as { rows: Array<{ n: number }> }
    return result.rows[0]?.n ?? -1
  }
  return {
    business: await n(
      sql`select count(*)::int as n from connections where workspace_id = ${workspaceId} and kind = 'business'`,
    ),
    connections: await n(
      sql`select count(*)::int as n from connections where workspace_id = ${workspaceId}`,
    ),
    credentials: await n(
      sql`select count(*)::int as n from connector_credentials where workspace_id = ${workspaceId}`,
    ),
    audits: await n(
      sql`select count(*)::int as n from audit_log where workspace_id = ${workspaceId} and action = 'connection_created'`,
    ),
  }
}

async function repoCreationCounts(repo: WorkspaceRepository): Promise<CreationCounts> {
  const connections = await repo.listConnections()
  const credentials = await Promise.all(connections.map((c) => repo.getCredential(c.id)))
  const audits = (await repo.listAudit()).filter((entry) => entry.action === 'connection_created')
  return {
    business: connections.filter((c) => c.kind === 'business').length,
    connections: connections.length,
    credentials: credentials.filter(Boolean).length,
    audits: audits.length,
  }
}

async function expectBusinessSourceSlots(
  runtime: IntegrationRuntime,
  repo: WorkspaceRepository,
  counts: () => Promise<CreationCounts>,
  idPrefix = 'biz',
) {
  const dataset = buildDemoDataset({ now: NOW })
  const first = await runtime.addConnection(repo, {
    id: `${idPrefix}_1`,
    connector: createMockCrmConnector(dataset.crm),
    displayName: 'CRM A',
    credentials: { accessToken: 'a' },
    actorId: 'owner',
  })
  const second = await runtime.addConnection(repo, {
    id: `${idPrefix}_2`,
    connector: createMockCrmConnector(dataset.crm),
    displayName: 'CRM B',
    credentials: { accessToken: 'b' },
    actorId: 'owner',
  })
  const third = await runtime.addConnection(repo, {
    id: `${idPrefix}_3`,
    connector: createMockCommerceConnector(dataset.commerce),
    displayName: 'Commerce',
    credentials: { accessToken: 'c' },
    actorId: 'owner',
  })
  expect([first.position, second.position, third.position]).toEqual([1, 2, 3])
  const fourth = await runtime
    .addConnection(repo, {
      id: `${idPrefix}_4`,
      connector: createMockBookingConnector(dataset.booking),
      displayName: 'Booking',
      credentials: { accessToken: 'd' },
      actorId: 'owner',
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  expect(fourth).toBeInstanceOf(EntitlementError)
  expect((fourth as EntitlementError).code).toBe('ENTITLEMENT_EXCEEDED')
  expect(await counts()).toEqual({ business: 3, connections: 3, credentials: 3, audits: 3 })
  const auxiliary = await runtime.addConnection(repo, {
    id: `${idPrefix}_aux`,
    kind: 'auxiliary',
    connector: aeraTrackingConnector,
    displayName: 'Tracking',
    credentials: {},
    actorId: 'owner',
  })
  expect(auxiliary.kind).toBe('auxiliary')
  expect(await counts()).toMatchObject({ business: 3, connections: 4, credentials: 4, audits: 4 })
}

async function expectSaveConnectionUpdateGuard(
  repo: WorkspaceRepository,
  counts: () => Promise<CreationCounts>,
) {
  const connections = await repo.listConnections()
  const auxiliary = connections.find((connection) => connection.kind === 'auxiliary')
  const business = connections.find((connection) => connection.kind === 'business')
  expect(auxiliary).toBeTruthy()
  expect(business).toBeTruthy()

  const before = await counts()
  const missing = { ...business!, id: 'bypass_new_connection', position: 99 }
  const missingError = await repo.saveConnection(missing).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(missingError).toBeInstanceOf(ConnectionUpdateError)
  expect((missingError as ConnectionUpdateError).code).toBe('CONNECTION_NOT_FOUND')

  const kindError = await repo.saveConnection({ ...auxiliary!, kind: 'business' }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(kindError).toBeInstanceOf(ConnectionUpdateError)
  expect((kindError as ConnectionUpdateError).code).toBe('IMMUTABLE_CONNECTION_FIELD')

  const createdAtError = await repo
    .saveConnection({ ...business!, createdAt: '1999-01-01T00:00:00.000Z' })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  expect(createdAtError).toBeInstanceOf(ConnectionUpdateError)
  expect((createdAtError as ConnectionUpdateError).code).toBe('IMMUTABLE_CONNECTION_FIELD')
  expect((await repo.getConnection(business!.id))?.createdAt).toBe(business!.createdAt)

  expect(await counts()).toEqual(before)

  await repo.saveConnection({
    ...business!,
    health: { ...business!.health, status: 'healthy', errorCount: 0 },
  })
  expect((await repo.getConnection(business!.id))?.health.status).toBe('healthy')
}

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

  it('persists OAuth state server-side and consumes it exactly once', async () => {
    const repo = await newWorkspace('ws_oauth_state', 'OAuth state')
    await repo.saveOAuthTransaction({
      id: 'oauth_tx_1',
      workspaceId: repo.workspaceId,
      providerKey: 'provider',
      actorId: 'owner',
      connectionKind: 'business',
      stateHash: 'state-hash',
      requestedScopes: ['read'],
      createdAt: '2026-09-20T12:00:00.000Z',
      expiresAt: '2026-09-20T12:10:00.000Z',
      consumedAt: null,
    })
    const first = await pgStore.consumeOAuthTransaction({
      providerKey: 'provider',
      stateHash: 'state-hash',
      at: '2026-09-20T12:01:00.000Z',
    })
    expect(first).toMatchObject({
      id: 'oauth_tx_1',
      workspaceId: repo.workspaceId,
      consumedAt: '2026-09-20T12:01:00.000Z',
    })
    expect(
      await pgStore.consumeOAuthTransaction({
        providerKey: 'provider',
        stateHash: 'state-hash',
        at: '2026-09-20T12:02:00.000Z',
      }),
    ).toBeUndefined()
  })

  it('rejects cross-workspace writes through a bound repository', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const connection = (await repo.getConnection(DEMO_CONNECTIONS.crm))!
    await expect(repo.saveConnection({ ...connection, workspaceId: 'ws_other' })).rejects.toThrow(
      /Cross-workspace/,
    )
  })

  it('rejects business-graph edges that reference another workspace records', async () => {
    const demo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const foreignRecord = (await demo.listRecords())[0]!
    const workspace = {
      ...(await demo.getWorkspace()),
      id: 'ws_graph_isolation',
      name: 'Graph isolation',
      isDemo: false,
    }
    await pgStore.createWorkspace(workspace)
    const repo = await pgStore.forWorkspace(workspace.id)
    await expect(
      repo.replaceBusinessGraphEdges([
        {
          workspaceId: workspace.id,
          fromRecordId: foreignRecord.id,
          toRecordId: foreignRecord.id,
          relationType: 'same_business_outcome',
          sourceConnectionId: null,
          attributionMethod: 'exact_external_id',
          confidence: 1,
          validFrom: NOW.toISOString(),
          validTo: null,
          calculatedAt: NOW.toISOString(),
        },
      ]),
    ).rejects.toThrow(/Cross-workspace graph edge/)
  })

  it('persists investigations across store reconstruction and keeps them tenant-scoped', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const investigation: Investigation = {
      id: 'inv_persisted',
      workspaceId: DEMO_WORKSPACE_ID,
      trigger: { kind: 'insight', id: 'insight-1', type: 'REVENUE_DROP' },
      titleKey: 'insight.revenueDrop',
      status: 'open',
      period: { from: '2026-09-19T00:00:00.000Z', to: '2026-09-20T00:00:00.000Z' },
      comparisonPeriod: {
        from: '2026-09-18T00:00:00.000Z',
        to: '2026-09-19T00:00:00.000Z',
      },
      primaryMetricKey: 'verified_paid_revenue',
      evidence: [],
      hypotheses: [],
      confidence: 'high',
      estimatedImpact: null,
      recommendations: ['inspect_revenue'],
      createdBy: 'user_demo_owner',
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    }
    await repo.saveInvestigation(investigation)

    const restarted = new DrizzleTenantStore(pg.db)
    const reloaded = await (
      await restarted.forWorkspace(DEMO_WORKSPACE_ID)
    ).getInvestigation(investigation.id)
    expect(reloaded).toEqual(investigation)

    const other = await newWorkspace('ws_investigation_empty', 'Investigation isolation')
    expect(await other.listInvestigations()).toEqual([])
    await expect(
      other.saveInvestigation({
        ...investigation,
        id: 'inv_cross',
        workspaceId: DEMO_WORKSPACE_ID,
      }),
    ).rejects.toThrow(/Cross-workspace/)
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

  it('addConnection commits connection, ciphertext and audit atomically', async () => {
    const repo = await newWorkspace('ws_connection_create', 'Connection create')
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
    expect(await rowCounts('conn_new')).toEqual({ connections: 1, credentials: 1, audits: 1 })
    expect(
      (await repo.listAudit()).filter((entry) => entry.action === 'connection_created'),
    ).toHaveLength(1)
    expect(
      await new CredentialVault({ keyBase64: KEY }).get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: 'conn_new',
      }),
    ).toEqual({ accessToken: 'secret-token', webhookSecret: dataset.crm.webhookSecret })
  })

  it('rolls back connection, credential and audit when the sealed credential is invalid', async () => {
    const repo = await newWorkspace('ws_connection_db_failure', 'Connection DB failure')
    class MismatchVault extends CredentialVault {
      override seal(
        ref: Parameters<CredentialVault['seal']>[0],
        credentials: Parameters<CredentialVault['seal']>[1],
        at: string,
      ) {
        const sealed = super.seal(ref, credentials, at)
        return { ...sealed, connectionId: 'conn_missing_parent' }
      }
    }
    const runtime = new IntegrationRuntime({
      store: pgStore,
      vault: new MismatchVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expect(
      runtime.addConnection(repo, {
        id: 'conn_db_failure',
        connector: createMockCrmConnector(buildDemoDataset({ now: NOW }).crm),
        displayName: 'Broken source',
        credentials: { accessToken: 'secret-token' },
        actorId: 'owner',
      }),
    ).rejects.toThrow(/does not belong to the connection/)
    expect(await rowCounts('conn_db_failure')).toEqual({
      connections: 0,
      credentials: 0,
      audits: 0,
    })
    expect(await rowCounts('conn_missing_parent')).toEqual({
      connections: 0,
      credentials: 0,
      audits: 0,
    })
    expect(
      (await repo.listAudit()).filter((entry) => entry.action === 'connection_created'),
    ).toEqual([])
  })

  it('does not open a transaction when encryption fails', async () => {
    const repo = await newWorkspace('ws_connection_rollback', 'Connection rollback')
    class FailingVault extends CredentialVault {
      override seal(..._args: Parameters<CredentialVault['seal']>): never {
        throw new Error('simulated encryption failure')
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
        connector: createMockCrmConnector(buildDemoDataset({ now: NOW }).crm),
        displayName: 'Broken source',
        credentials: { accessToken: 'secret-token' },
        actorId: 'owner',
      }),
    ).rejects.toThrow(/simulated encryption failure/)
    expect(await rowCounts('conn_should_rollback')).toEqual({
      connections: 0,
      credentials: 0,
      audits: 0,
    })
  })

  it('does not upsert or partially mutate on a duplicate connection id', async () => {
    const repo = await newWorkspace('ws_connection_duplicate', 'Connection duplicate')
    const dataset = buildDemoDataset({ now: NOW })
    const runtime = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    const input = {
      id: 'conn_dup',
      connector: createMockCrmConnector(dataset.crm),
      displayName: 'Original',
      credentials: { accessToken: 'first-secret' },
      actorId: 'owner',
    }
    await runtime.addConnection(repo, input)
    await expect(
      runtime.addConnection(repo, {
        ...input,
        displayName: 'Overwrite attempt',
        credentials: { accessToken: 'second-secret' },
      }),
    ).rejects.toThrow()
    expect(await rowCounts('conn_dup')).toEqual({ connections: 1, credentials: 1, audits: 1 })
    expect((await repo.getConnection('conn_dup'))?.displayName).toBe('Original')
    expect(
      await new CredentialVault({ keyBase64: KEY }).get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: 'conn_dup',
      }),
    ).toEqual({ accessToken: 'first-secret' })
  })

  it('enforces the 3 business-source entitlement and ignores auxiliary sources', async () => {
    const repo = await newWorkspace('ws_business_slots', 'Business slots')
    const runtime = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expectBusinessSourceSlots(runtime, repo, () => workspaceCreationCounts(repo.workspaceId))
  })

  it('saveConnection is update-only and cannot bypass the business-source entitlement', async () => {
    const repo = await newWorkspace('ws_update_guard', 'Update guard')
    const runtime = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expectBusinessSourceSlots(
      runtime,
      repo,
      () => workspaceCreationCounts(repo.workspaceId),
      'guard',
    )
    await expectSaveConnectionUpdateGuard(repo, () => workspaceCreationCounts(repo.workspaceId))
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

  it('keeps expected and verified paid revenue separate in the database', () => {
    const m = postgres.current.metrics
    expect(m.verified_paid_revenue).toMatchObject({ trust: 'VERIFIED' })
    expect(m.verified_paid_revenue.revenueType).toBe('VERIFIED_PAID_REVENUE')
    expect(m.expected_revenue.revenueType).toBe('EXPECTED_REVENUE')
    expect(m.expected_revenue.trust).not.toBe('VERIFIED')
    expect(m.verified_paid_revenue.value).toBe(memory.current.metrics.verified_paid_revenue.value)
    expect(m.expected_revenue.value).toBe(memory.current.metrics.expected_revenue.value)
  })
})

describe('Memory tenant store connection update guard', () => {
  it('matches the update-only connection contract', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id: 'ws_memory_update_guard',
      name: 'Memory update guard',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: { ...MVP_ENTITLEMENTS },
    })
    const repo = await store.forWorkspace('ws_memory_update_guard')
    const runtime = new IntegrationRuntime({
      store,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expectBusinessSourceSlots(runtime, repo, () => repoCreationCounts(repo))
    await expectSaveConnectionUpdateGuard(repo, () => repoCreationCounts(repo))
  })
})

const job = (id: string, overrides: Partial<SyncJob> = {}): SyncJob => ({
  id,
  workspaceId: DEMO_WORKSPACE_ID,
  connectionId: DEMO_CONNECTIONS.crm,
  kind: 'incremental',
  state: 'queued',
  cursor: null,
  recordsFetched: 0,
  recordsNormalized: 0,
  duplicates: 0,
  warnings: [],
  retryCount: 0,
  nextRetryAt: null,
  startedAt: '2026-09-20T11:00:00.000Z',
  finishedAt: null,
  durationMs: null,
  errorCode: null,
  leaseExpiresAt: null,
  leaseOwner: null,
  ...overrides,
})

describe('durable sync_jobs queue (PGlite)', () => {
  const AT = '2026-09-20T12:00:00.000Z'

  const claim = (limit: number, leaseOwner: string) => ({
    limit,
    at: AT,
    leaseUntil: '2026-09-20T12:10:00.000Z',
    leaseOwner,
  })

  it('claims due queued and rate-limited jobs exactly once, and reclaims expired leases', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const { crm, commerce, booking } = DEMO_CONNECTIONS
    await repo.saveSyncJob(job('q_due'))
    await repo.saveSyncJob(
      job('q_rl_due', {
        connectionId: commerce,
        state: 'rate_limited',
        nextRetryAt: AT,
        finishedAt: '2026-09-20T11:01:00.000Z',
        durationMs: 60_000,
        errorCode: 'RATE_LIMITED',
        retryCount: 2,
      }),
    )
    await repo.saveSyncJob(
      job('q_rl_later', {
        kind: 'reconciliation',
        state: 'rate_limited',
        nextRetryAt: '2026-09-20T13:00:00.000Z',
      }),
    )
    await repo.saveSyncJob(job('q_done', { connectionId: booking, state: 'succeeded' }))
    await repo.saveSyncJob(
      job('q_expired', {
        connectionId: commerce,
        kind: 'reconciliation',
        state: 'running',
        startedAt: '2026-09-20T10:00:00.000Z',
        leaseExpiresAt: '2026-09-20T11:59:59.000Z',
        leaseOwner: 'dead-worker',
      }),
    )
    await repo.saveSyncJob(
      job('q_live', {
        connectionId: crm,
        kind: 'initial',
        state: 'running',
        startedAt: '2026-09-20T09:00:00.000Z',
        leaseExpiresAt: '2026-09-20T12:00:01.000Z',
        leaseOwner: 'live-worker',
      }),
    )

    const [a, b] = await Promise.all([
      repo.claimSyncJobs(claim(2, 'owner-a')),
      repo.claimSyncJobs(claim(10, 'owner-b')),
    ])
    const claimed = [...a!, ...b!]
    const ids = claimed.map((j) => j.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.sort()).toEqual(['q_due', 'q_expired', 'q_rl_due'])
    for (const [batch, owner] of [
      [a!, 'owner-a'],
      [b!, 'owner-b'],
    ] as const)
      for (const j of batch) {
        expect(j).toMatchObject({ leaseOwner: owner, leaseExpiresAt: '2026-09-20T12:10:00.000Z' })
        expect(await repo.getSyncJob(j.id)).toMatchObject({ leaseOwner: owner })
      }
    const reset = {
      state: 'running',
      startedAt: AT,
      finishedAt: null,
      durationMs: null,
      errorCode: null,
      nextRetryAt: null,
    }
    expect(claimed.find((j) => j.id === 'q_rl_due')).toMatchObject({ ...reset, retryCount: 2 })
    expect(await repo.getSyncJob('q_rl_due')).toMatchObject({ ...reset, retryCount: 2 })
    expect((await repo.getSyncJob('q_due'))?.retryCount).toBe(0)
    expect((await repo.getSyncJob('q_expired'))?.retryCount).toBe(1)
    expect((await repo.getSyncJob('q_rl_later'))?.state).toBe('rate_limited')
    expect(await repo.getSyncJob('q_live')).toMatchObject({
      state: 'running',
      leaseOwner: 'live-worker',
    })
    expect(await repo.claimSyncJobs(claim(10, 'owner-c'))).toEqual([])

    for (const id of ['q_due', 'q_rl_due', 'q_rl_later', 'q_expired', 'q_live'])
      await repo.saveSyncJob({ ...(await repo.getSyncJob(id))!, state: 'succeeded' })
  })

  it('re-enqueueing an existing id never resets a claimed job to queued', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const input = {
      id: 'enq_once',
      connectionId: DEMO_CONNECTIONS.crm,
      kind: 'incremental',
      at: AT,
    } as const
    await enqueueSyncJob(repo, input)
    expect((await repo.claimSyncJobs(claim(10, 'w'))).map((j) => j.id)).toEqual(['enq_once'])
    expect(await enqueueSyncJob(repo, input)).toMatchObject({
      created: false,
      job: { state: 'running' },
    })
    expect((await repo.getSyncJob('enq_once'))?.state).toBe('running')
    await repo.saveSyncJob(job('enq_once', { state: 'succeeded' }))
  })

  it.each([
    ['PostgreSQL', () => Promise.resolve(pgStore as TenantStore)],
    [
      'memory',
      async () => {
        const store = new MemoryTenantStore()
        await provisionDemoWorkspace(new IntegrationRuntime({ store, now: () => NOW }), {
          now: NOW,
        })
        return store as TenantStore
      },
    ],
  ])('%s: pending sync work for a connection is coalesced, never piled up', async (_, getStore) => {
    const repo = await (await getStore()).forWorkspace(DEMO_WORKSPACE_ID)
    const enqueue = (id: string, at = AT) =>
      enqueueSyncJob(repo, { id, connectionId: DEMO_CONNECTIONS.crm, kind: 'incremental', at })
    const pendingCrm = async () =>
      (await repo.listSyncJobs(DEMO_CONNECTIONS.crm)).filter((j) =>
        ['queued', 'running', 'rate_limited'].includes(j.state),
      )

    // Concurrent clicks: exactly one job is created, all callers get it back.
    const clicks = await Promise.all(['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => enqueue(id)))
    expect(clicks.filter((r) => r.created)).toHaveLength(1)
    const first = clicks.find((r) => r.created)!.job.id
    expect(new Set(clicks.map((r) => r.job.id))).toEqual(new Set([first]))

    // Running, then rate-limited: still coalesced across later scheduler buckets.
    await repo.claimSyncJobs(claim(10, 'w'))
    expect(await enqueue('scheduled:b2')).toMatchObject({ created: false, job: { id: first } })
    const running = (await repo.getSyncJob(first))!
    await repo.saveSyncJob({
      ...running,
      state: 'rate_limited',
      nextRetryAt: '2026-09-20T12:30:00.000Z',
      finishedAt: AT,
      errorCode: 'RATE_LIMITED',
    })
    expect(await enqueue('scheduled:b3')).toMatchObject({
      created: false,
      job: { id: first, state: 'rate_limited' },
    })
    expect(await pendingCrm()).toHaveLength(1)

    // A different kind is independent work.
    expect(
      (
        await enqueueSyncJob(repo, {
          id: 'recon',
          connectionId: DEMO_CONNECTIONS.crm,
          kind: 'reconciliation',
          at: AT,
        })
      ).created,
    ).toBe(true)

    // Once the job finishes, new work can be queued again.
    await repo.saveSyncJob({ ...running, state: 'succeeded', finishedAt: AT })
    await repo.saveSyncJob(job('recon', { kind: 'reconciliation', state: 'succeeded' }))
    const next = await enqueue('scheduled:b4')
    expect(next.created).toBe(true)
    await repo.saveSyncJob({ ...next.job, state: 'succeeded' })
    expect(await pendingCrm()).toEqual([])
  })

  it('a restarted runtime executes queued jobs via the registry and never leaves them running', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const dataset = buildDemoDataset({ now: NOW })
    const restarted = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: KEY }),
      resolver: new ConnectorRegistry().register('mock-crm', () =>
        createMockCrmConnector(dataset.crm),
      ).resolve,
      now: () => NOW,
    })
    await enqueueSyncJob(repo, {
      id: 'run_crm',
      connectionId: DEMO_CONNECTIONS.crm,
      kind: 'incremental',
      at: AT,
    })
    await enqueueSyncJob(repo, {
      id: 'run_unregistered',
      connectionId: DEMO_CONNECTIONS.commerce,
      kind: 'incremental',
      at: AT,
    })
    expect(await runDueSyncJobs(restarted, repo, { limit: 10, now: () => NOW })).toBe(2)
    expect((await repo.getSyncJob('run_crm'))?.state).toBe('succeeded')
    expect(await repo.getSyncJob('run_unregistered')).toMatchObject({
      state: 'failed',
      errorCode: 'SYNC_FAILED',
    })
    expect((await repo.listSyncJobs()).filter((j) => j.state === 'running')).toEqual([])
  })

  it('a wrong credential key fails the job instead of leaking or hanging', async () => {
    const repo = await pgStore.forWorkspace(DEMO_WORKSPACE_ID)
    const dataset = buildDemoDataset({ now: NOW })
    const wrongKey = new IntegrationRuntime({
      store: pgStore,
      vault: new CredentialVault({ keyBase64: Buffer.alloc(32, 9).toString('base64') }),
      resolver: new ConnectorRegistry().register('mock-crm', () =>
        createMockCrmConnector(dataset.crm),
      ).resolve,
      now: () => NOW,
    })
    await enqueueSyncJob(repo, {
      id: 'run_wrong_key',
      connectionId: DEMO_CONNECTIONS.crm,
      kind: 'incremental',
      at: AT,
    })
    await runDueSyncJobs(wrongKey, repo, { limit: 10, now: () => NOW })
    expect((await repo.getSyncJob('run_wrong_key'))?.state).toBe('failed')
  })
})

describe('memory tenant store: atomic connection creation', () => {
  async function memoryRepo(id = 'ws_memory_create') {
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id,
      name: 'Memory create',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    return { store, repo: await store.forWorkspace(id) }
  }

  async function bundleCounts(
    repo: Awaited<ReturnType<typeof memoryRepo>>['repo'],
    connectionId: string,
  ) {
    const created = (await repo.listAudit()).filter(
      (entry) => entry.action === 'connection_created' && entry.targetId === connectionId,
    )
    return {
      connections: (await repo.getConnection(connectionId)) ? 1 : 0,
      credentials: (await repo.getCredential(connectionId)) ? 1 : 0,
      audits: created.length,
    }
  }

  it('addConnection commits connection, ciphertext and audit atomically', async () => {
    const { store, repo } = await memoryRepo()
    const dataset = buildDemoDataset({ now: NOW })
    const runtime = new IntegrationRuntime({
      store,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await runtime.addConnection(repo, {
      id: 'conn_mem',
      connector: createMockCrmConnector(dataset.crm),
      displayName: 'Memory source',
      credentials: { accessToken: 'secret-token' },
      actorId: 'owner',
    })
    expect(await bundleCounts(repo, 'conn_mem')).toEqual({
      connections: 1,
      credentials: 1,
      audits: 1,
    })
    expect(
      await new CredentialVault({ keyBase64: KEY }).get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: 'conn_mem',
      }),
    ).toEqual({ accessToken: 'secret-token' })
  })

  it('rolls back all three when the sealed credential is invalid', async () => {
    const { store, repo } = await memoryRepo('ws_memory_mismatch')
    class MismatchVault extends CredentialVault {
      override seal(
        ref: Parameters<CredentialVault['seal']>[0],
        credentials: Parameters<CredentialVault['seal']>[1],
        at: string,
      ) {
        return { ...super.seal(ref, credentials, at), connectionId: 'conn_missing_parent' }
      }
    }
    const runtime = new IntegrationRuntime({
      store,
      vault: new MismatchVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expect(
      runtime.addConnection(repo, {
        id: 'conn_mem_fail',
        connector: createMockCrmConnector(buildDemoDataset({ now: NOW }).crm),
        displayName: 'Broken',
        credentials: { accessToken: 'secret-token' },
        actorId: 'owner',
      }),
    ).rejects.toThrow(/does not belong to the connection/)
    expect(await bundleCounts(repo, 'conn_mem_fail')).toEqual({
      connections: 0,
      credentials: 0,
      audits: 0,
    })
    expect(await repo.getCredential('conn_missing_parent')).toBeUndefined()
  })

  it('does not persist anything when encryption fails', async () => {
    const { store, repo } = await memoryRepo('ws_memory_encrypt')
    class FailingVault extends CredentialVault {
      override seal(..._args: Parameters<CredentialVault['seal']>): never {
        throw new Error('simulated encryption failure')
      }
    }
    const runtime = new IntegrationRuntime({
      store,
      vault: new FailingVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expect(
      runtime.addConnection(repo, {
        id: 'conn_mem_encrypt',
        connector: createMockCrmConnector(buildDemoDataset({ now: NOW }).crm),
        displayName: 'Broken',
        credentials: { accessToken: 'secret-token' },
        actorId: 'owner',
      }),
    ).rejects.toThrow(/simulated encryption failure/)
    expect(await bundleCounts(repo, 'conn_mem_encrypt')).toEqual({
      connections: 0,
      credentials: 0,
      audits: 0,
    })
  })

  it('does not upsert or partially mutate on a duplicate connection id', async () => {
    const { store, repo } = await memoryRepo('ws_memory_dup')
    const runtime = new IntegrationRuntime({
      store,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    const input = {
      id: 'conn_mem_dup',
      connector: createMockCrmConnector(buildDemoDataset({ now: NOW }).crm),
      displayName: 'Original',
      credentials: { accessToken: 'first-secret' },
      actorId: 'owner',
    }
    await runtime.addConnection(repo, input)
    await expect(
      runtime.addConnection(repo, {
        ...input,
        displayName: 'Overwrite attempt',
        credentials: { accessToken: 'second-secret' },
      }),
    ).rejects.toThrow(/already exists/)
    expect(await bundleCounts(repo, 'conn_mem_dup')).toEqual({
      connections: 1,
      credentials: 1,
      audits: 1,
    })
    expect((await repo.getConnection('conn_mem_dup'))?.displayName).toBe('Original')
    expect(
      await new CredentialVault({ keyBase64: KEY }).get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: 'conn_mem_dup',
      }),
    ).toEqual({ accessToken: 'first-secret' })
  })

  it('enforces the 3 business-source entitlement and ignores auxiliary sources', async () => {
    const { store, repo } = await memoryRepo('ws_memory_slots')
    const runtime = new IntegrationRuntime({
      store,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await expectBusinessSourceSlots(runtime, repo, () => repoCreationCounts(repo))
  })

  it('serializes concurrent business-source creates so the fourth slot is taken once', async () => {
    const { store, repo } = await memoryRepo('ws_memory_slot_race')
    const dataset = buildDemoDataset({ now: NOW })
    const runtime = new IntegrationRuntime({
      store,
      vault: new CredentialVault({ keyBase64: KEY }),
      now: () => NOW,
    })
    await runtime.addConnection(repo, {
      id: 'seed_1',
      connector: createMockCrmConnector(dataset.crm),
      displayName: 'Seed 1',
      credentials: { accessToken: '1' },
      actorId: 'owner',
    })
    await runtime.addConnection(repo, {
      id: 'seed_2',
      connector: createMockCommerceConnector(dataset.commerce),
      displayName: 'Seed 2',
      credentials: { accessToken: '2' },
      actorId: 'owner',
    })
    const attempts = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        runtime
          .addConnection(repo, {
            id: `race_${i}`,
            connector: createMockBookingConnector(dataset.booking),
            displayName: `Race ${i}`,
            credentials: { accessToken: String(i) },
            actorId: 'owner',
          })
          .then(
            (connection) => ({ ok: true as const, connection }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
      ),
    )
    const wins = attempts.filter((result) => result.ok)
    expect(wins).toHaveLength(1)
    expect(wins[0]?.connection.position).toBe(3)
    const business = (await repo.listConnections()).filter((c) => c.kind === 'business')
    expect(business).toHaveLength(3)
    expect(new Set(business.map((c) => c.position)).size).toBe(3)
    expect(await repoCreationCounts(repo)).toEqual({
      business: 3,
      connections: 3,
      credentials: 3,
      audits: 3,
    })
  })
})
