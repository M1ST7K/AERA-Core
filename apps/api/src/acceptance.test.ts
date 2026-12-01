import { startRestFixture, type RestFixture } from '@aera/connector-testkit/rest-fixture'
import type {
  ActivatedSourceDto,
  AuthSessionDto,
  ConnectionDetailDto,
  ConnectionsDto,
  DashboardDto,
  MappingImpactDto,
  MappingUpdatedDto,
  ConnectionMutationDto,
  MeDto,
  MetricDto,
  RestDraftDto,
  RestSampleResultDto,
  RestTestResultDto,
  RestValidationDto,
  RevenueDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { createPgliteDb, DrizzleTenantStore, type PgliteDb } from '@aera/db'
import { CREDENTIAL_CONFIRM_DELAY_MS } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { analyzeWorkspace, defaultPeriods } from '@aera/semantic-layer'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

/**
 * Phase G acceptance, end to end through the public API and the durable queue:
 * register → workspace → REST source A (customers + deals with expected value) → sync →
 * dashboard → API restart + session restore → REST source B (payments, different auth, linked
 * by order number) → expected and verified revenue stay separate facts.
 */

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 5).toString('base64')
const CRM_TOKEN = 'crm-live-token-7f3a'
const PAY_KEY = 'pay-live-key-91bd'
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString()

let pg: { db: PgliteDb; close: () => Promise<void> }
let crm: RestFixture
let payments: RestFixture
let config: ProductionApiConfig
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
const responses: string[] = []

type App = typeof api.app

async function call<T>(
  app: App,
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
  const text = await res.text()
  responses.push(text)
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T }
}

/**
 * The production worker's execution path: a separate runtime rebuilt from persisted state.
 * `aheadMs` lets the clock pass a scheduled retry (such as a credential re-check).
 */
async function runWorker(workspaceId: string, aheadMs = 0) {
  const registry = createBuiltinConnectorRegistry({ restEgress: config.restEgress })
  const worker = new IntegrationRuntime({
    store: new DrizzleTenantStore(pg.db),
    vault: new CredentialVault({ keyBase64: KEY }),
    resolver: registry.resolve,
  })
  const repo = await worker.store.forWorkspace(workspaceId)
  let claimed = 0
  for (let i = 0; i < 10; i += 1) {
    const n = await runDueSyncJobs(worker, repo, {
      limit: 4,
      now: () => new Date(Date.now() + aheadMs),
      workerId: 'acceptance',
    })
    claimed += n
    if (n === 0) break
  }
  return claimed
}

const metric = (list: MetricDto[], key: string) => list.find((m) => m.key === key)

beforeAll(async () => {
  pg = await createPgliteDb()
  crm = await startRestFixture({
    auth: { kind: 'bearer', token: CRM_TOKEN },
    resources: {
      '/api/v1/clients': {
        pagination: 'page',
        root: 'data',
        records: [
          { id: 'C-1', name: 'ООО Ромашка', created_at: daysAgo(20) },
          { id: 'C-2', name: 'ИП Лютик', created_at: daysAgo(15) },
        ],
      },
      '/api/v1/deals': {
        pagination: 'page',
        root: 'data',
        records: [
          {
            id: 'D-100',
            stage: 'contract',
            price: '30000.00',
            currency: 'RUB',
            client_id: 'C-1',
            created_at: daysAgo(5),
            updated_at: daysAgo(1),
          },
          {
            id: 'D-101',
            stage: 'lost',
            price: '12000.00',
            currency: 'RUB',
            client_id: 'C-2',
            created_at: daysAgo(6),
            updated_at: daysAgo(2),
          },
          {
            id: 'D-102',
            stage: 'won',
            price: '5000.00',
            currency: 'RUB',
            client_id: 'C-2',
            created_at: daysAgo(7),
            updated_at: daysAgo(3),
          },
        ],
      },
    },
  })
  payments = await startRestFixture({
    auth: { kind: 'api_key_header', header: 'X-Api-Key', key: PAY_KEY },
    resources: {
      '/v2/payments': {
        pagination: 'offset',
        root: 'items',
        records: [
          {
            uid: 'P-1',
            sum: 27000,
            cur: 'rub',
            state: 'succeeded',
            order_number: 'D-100',
            paid_at: daysAgo(1),
          },
          {
            uid: 'P-2',
            sum: 999,
            cur: 'rub',
            state: 'pending',
            order_number: 'D-100',
            paid_at: daysAgo(1),
          },
        ],
      },
    },
  })
  config = {
    databaseUrl: 'postgres://unused',
    credentialsKeyBase64: KEY,
    corsOrigins: ['tauri://localhost'],
    auth: { provider: 'password', registrationOpen: true },
    // The fixtures run on loopback, so the operator allowlists exactly these two endpoints.
    restEgress: { allowlist: [`127.0.0.1:${crm.port}`, `127.0.0.1:${payments.port}`] },
  }
  api = await bootstrapProductionApi(config, { scrypt: FAST, database: pg })
}, 60_000)

afterAll(async () => {
  await Promise.all([crm?.close(), payments?.close()])
  await pg?.close()
})

describe('v0.1 acceptance: two REST sources, durable sync, restart, revenue separation', () => {
  let session: AuthSessionDto
  let workspace: WorkspaceSummaryDto
  let sourceA: ActivatedSourceDto
  let sourceB: ActivatedSourceDto

  const draftA = (): RestDraftDto => ({
    connection: { baseUrl: `${crm.url}/api/v1`, auth: { kind: 'bearer' } },
    secrets: { token: CRM_TOKEN },
    resources: [
      {
        key: 'clients',
        entityType: 'customer',
        path: '/clients',
        responseRoot: 'data',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
        pageSize: 50,
        idPath: 'id',
        createdAtPath: 'created_at',
      },
      {
        key: 'deals',
        entityType: 'opportunity',
        path: '/deals',
        responseRoot: 'data',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
        pageSize: 50,
        idPath: 'id',
        createdAtPath: 'created_at',
        updatedAtPath: 'updated_at',
      },
    ],
    fieldMaps: {
      clients: { label: { path: 'name' } },
      deals: {
        amount: { path: 'price', unit: 'major' },
        currency: { path: 'currency' },
        status: { path: 'stage' },
        relations: { customer: { path: 'client_id', target: 'clients' } },
      },
    },
    statusMaps: { opportunity: { contract: 'committed', won: 'completed', lost: 'lost' } },
  })

  it('1. registers and creates a real (non-demo) workspace expecting two sources', async () => {
    const registered = await call<AuthSessionDto>(api.app, 'POST', '/auth/register', {
      body: { email: 'owner@acme.example', password: 'acceptance password', displayName: 'Owner' },
    })
    expect(registered.status).toBe(201)
    session = registered.body
    const created = await call<WorkspaceSummaryDto>(api.app, 'POST', '/workspaces', {
      token: session.accessToken,
      body: {
        name: 'ACME',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        expectedBusinessSources: 2,
      },
    })
    expect(created.status).toBe(201)
    workspace = created.body
    expect(workspace).toMatchObject({ isDemo: false, expectedBusinessSources: 2, role: 'owner' })
  })

  it('1b. keeps company settings in Core and rejects unknown values', async () => {
    const saved = await call<WorkspaceSummaryDto>(api.app, 'PATCH', `/workspaces/${workspace.id}`, {
      token: session.accessToken,
      body: { industry: 'services', reportingPeriod: 'calendar_quarter' },
    })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ industry: 'services', reportingPeriod: 'calendar_quarter' })
    const cleared = await call<WorkspaceSummaryDto>(
      api.app,
      'PATCH',
      `/workspaces/${workspace.id}`,
      {
        token: session.accessToken,
        body: { industry: null },
      },
    )
    expect(cleared.body).toMatchObject({ industry: null, reportingPeriod: 'calendar_quarter' })
    const invalid = await call(api.app, 'PATCH', `/workspaces/${workspace.id}`, {
      token: session.accessToken,
      body: { reportingPeriod: 'weekly' },
    })
    expect(invalid.status).toBe(400)
  })

  it('2. tests the connection, fetches a sample and validates the mapping of source A', async () => {
    const test = await call<RestTestResultDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/sources/rest/test`,
      {
        token: session.accessToken,
        body: { connection: draftA().connection, secrets: draftA().secrets, path: '/deals' },
      },
    )
    expect(test.body).toMatchObject({ reachable: true, authAccepted: true, code: 'OK' })
    const wrong = await call<RestTestResultDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/sources/rest/test`,
      {
        token: session.accessToken,
        body: { connection: draftA().connection, secrets: { token: 'nope' }, path: '/deals' },
      },
    )
    expect(wrong.body).toMatchObject({ authAccepted: false, code: 'AUTH_INVALID' })

    const sample = await call<RestSampleResultDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/sources/rest/sample`,
      {
        token: session.accessToken,
        body: {
          connection: draftA().connection,
          secrets: draftA().secrets,
          resource: draftA().resources[1],
        },
      },
    )
    expect(sample.status).toBe(200)
    expect(sample.body.recordCount).toBe(3)
    expect(sample.body.fields.map((f) => f.path)).toEqual(
      expect.arrayContaining(['id', 'price', 'stage', 'client_id']),
    )

    const validation = await call<RestValidationDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/sources/rest/validate`,
      {
        token: session.accessToken,
        body: draftA(),
      },
    )
    expect(validation.body.valid).toBe(true)
    expect(validation.body.statuses['opportunity']).toEqual(['contract', 'lost', 'won'])
    expect(validation.body.capabilities).toMatchObject({
      customers: true,
      opportunities: true,
      expectedValue: true,
      verifiedRevenue: false,
    })
  })

  it('3. activates source A and the durable worker performs the initial sync', async () => {
    const activated = await call<ActivatedSourceDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/sources/rest`,
      {
        token: session.accessToken,
        body: { ...draftA(), displayName: 'CRM' },
      },
    )
    expect(activated.status).toBe(201)
    sourceA = activated.body
    expect(sourceA.jobState).toBe('queued')
    const before = await call<ConnectionsDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections`,
      { token: session.accessToken },
    )
    expect(before.body.connections[0]).toMatchObject({ syncState: 'queued', recordCount: 0 })

    expect(await runWorker(workspace.id)).toBeGreaterThan(0)

    const detail = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}`,
      { token: session.accessToken },
    )
    expect(detail.body.jobs[0]).toMatchObject({
      kind: 'initial',
      state: 'succeeded',
      recordsFetched: 5,
      recordsNormalized: 5,
    })
    expect(detail.body.connection).toMatchObject({
      syncState: 'succeeded',
      status: 'healthy',
      recordCount: 5,
    })
    expect(detail.body.mapping?.version).toBe(1)
    expect(detail.body.source?.baseUrl).toBe(`${crm.url}/api/v1`)
  })

  it('4. the dashboard shows expected revenue from real data; verified revenue is unknown, not zero', async () => {
    const revenue = await call<RevenueDto>(api.app, 'GET', `/workspaces/${workspace.id}/revenue`, {
      token: session.accessToken,
    })
    // Manual reconciliation: D-100 is the only open deal in the CRM, price 30000.00 RUB.
    expect(metric(revenue.body.metrics, 'expected_revenue')).toMatchObject({
      value: 3_000_000,
      revenueType: 'EXPECTED_REVENUE',
    })
    expect(metric(revenue.body.metrics, 'verified_paid_revenue')).toMatchObject({
      value: null,
      availability: 'unavailable',
      unavailableReason: 'CAPABILITY_MISSING',
    })
    const dashboard = await call<DashboardDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/dashboard`,
      { token: session.accessToken },
    )
    expect(dashboard.body.workspace.isDemo).toBe(false)
    expect(metric(dashboard.body.kpis, 'expected_revenue')?.value).toBe(3_000_000)
    expect(metric(dashboard.body.kpis, 'completed_outcomes')?.value).toBe(1)
    expect(dashboard.body.summary.map((m) => [m.key, m.value])).toEqual([
      ['customers', 2],
      ['new_intents', 3],
      ['completed_outcomes', 1],
      ['lead_to_completed_rate', 1 / 3],
      ['expected_revenue', 3_000_000],
      ['verified_paid_revenue', null],
      ['repeat_customer_rate', 0],
    ])
  })

  it('5. after an API restart the desktop session restores and sees the same persisted data', async () => {
    const before = await call<RevenueDto>(api.app, 'GET', `/workspaces/${workspace.id}/revenue`, {
      token: session.accessToken,
    })
    // Registration also opens a personal trial workspace, so compare with the list before restart.
    const meBefore = await call<MeDto>(api.app, 'GET', '/me', { token: session.accessToken })
    const restarted = await bootstrapProductionApi(config, {
      scrypt: FAST,
      database: { db: pg.db, close: async () => {} },
    })
    const restored = await call<AuthSessionDto>(restarted.app, 'POST', '/auth/refresh', {
      body: { refreshToken: session.refreshToken },
    })
    expect(restored.status).toBe(200)
    session = restored.body
    const me = await call<MeDto>(restarted.app, 'GET', '/me', { token: session.accessToken })
    expect(me.body.workspaces.map((w) => w.id)).toEqual(meBefore.body.workspaces.map((w) => w.id))
    expect(me.body.workspaces.map((w) => w.id)).toContain(workspace.id)
    const after = await call<RevenueDto>(
      restarted.app,
      'GET',
      `/workspaces/${workspace.id}/revenue`,
      { token: session.accessToken },
    )
    expect(after.body.metrics.map((m) => [m.key, m.value])).toEqual(
      before.body.metrics.map((m) => [m.key, m.value]),
    )
    api = restarted
  })

  it('6. a second source with different auth links payments by order number', async () => {
    const draftB: RestDraftDto = {
      connection: {
        baseUrl: `${payments.url}/v2`,
        auth: { kind: 'api_key_header', headerName: 'X-Api-Key' },
      },
      secrets: { apiKey: PAY_KEY },
      resources: [
        {
          key: 'payments',
          entityType: 'payment',
          path: '/payments',
          responseRoot: 'items',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 100,
          idPath: 'uid',
          createdAtPath: 'paid_at',
        },
      ],
      fieldMaps: {
        payments: {
          amount: { path: 'sum', unit: 'major' },
          currency: { path: 'cur' },
          confirmed: { path: 'state', values: ['succeeded'] },
          crossReferences: [{ field: 'order_number', path: 'order_number' }],
        },
      },
      statusMaps: {},
      links: [
        {
          field: 'order_number',
          toConnectionId: sourceA.connection.id,
          toProviderEntityType: 'deals',
        },
      ],
    }
    const activated = await call<ActivatedSourceDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/sources/rest`,
      {
        token: session.accessToken,
        body: { ...draftB, displayName: 'Платежи' },
      },
    )
    expect(activated.status).toBe(201)
    sourceB = activated.body
    expect(sourceB.connection.position).toBe(2)
    await runWorker(workspace.id)
    const connections = await call<ConnectionsDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections`,
      { token: session.accessToken },
    )
    // A payment-only source keeps a business position but takes no plan slot.
    expect(sourceB.connection.kind).toBe('business')
    expect(connections.body.businessSlots).toEqual({ used: 1, max: 3 })
    expect(
      connections.body.connections.map((c) => [c.displayName, c.syncState, c.recordCount]),
    ).toEqual([
      ['CRM', 'succeeded', 5],
      ['Платежи', 'succeeded', 2],
    ])
  })

  it('7. expected 30,000 and verified 27,000 stay separate; 57,000 is never shown', async () => {
    const revenue = await call<RevenueDto>(api.app, 'GET', `/workspaces/${workspace.id}/revenue`, {
      token: session.accessToken,
    })
    expect(metric(revenue.body.metrics, 'expected_revenue')).toMatchObject({
      value: 3_000_000,
      revenueType: 'EXPECTED_REVENUE',
      trust: 'VERIFIED',
    })
    expect(metric(revenue.body.metrics, 'verified_paid_revenue')).toMatchObject({
      value: 2_700_000,
      revenueType: 'VERIFIED_PAID_REVENUE',
      trust: 'VERIFIED',
    })
    expect(revenue.body.conflicts).toContainEqual({ concept: 'expected_vs_paid', count: 1 })
    const dashboard = await call<DashboardDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/dashboard`,
      { token: session.accessToken },
    )
    const everyValue = [...revenue.body.metrics, ...dashboard.body.kpis].map((m) => m.value)
    expect(everyValue).not.toContain(5_700_000)
    expect(everyValue).not.toContain(5_700_000 + 99_900)
    // The pending payment (999) is not provider-confirmed, so it is not verified revenue.
    expect(everyValue).not.toContain(2_799_900)

    const repo = await api.runtime.store.forWorkspace(workspace.id)
    const now = new Date()
    const analysis = await analyzeWorkspace(repo, { ...defaultPeriods(now, 30), now })
    const linked = analysis.current.resolution.outcomes.find((o) =>
      o.cluster.members.some((m) => m.source.providerEntityId === 'D-100'),
    )
    expect(linked).toMatchObject({ expectedValueBase: 3_000_000, state: 'committed' })
    expect(linked?.payments.map((p) => p.amountBase)).toEqual([2_700_000])
  })

  it('8. a payment that cannot be linked stays unresolved; nothing is invented', async () => {
    payments.upsert(
      '/v2/payments',
      {
        uid: 'P-3',
        sum: 1500,
        cur: 'RUB',
        state: 'succeeded',
        order_number: 'X-404',
        paid_at: daysAgo(1),
      },
      'uid',
    )
    await call(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/connections/${sourceB.connection.id}/sync`,
      { token: session.accessToken },
    )
    await runWorker(workspace.id)
    const repo = await api.runtime.store.forWorkspace(workspace.id)
    const now = new Date()
    const analysis = await analyzeWorkspace(repo, { ...defaultPeriods(now, 30), now })
    const unlinked = analysis.current.resolution.payments.find(
      (p) => p.record.source.providerEntityId === 'P-3',
    )
    expect(unlinked).toMatchObject({ clusterId: null, amountBase: 150_000 })
    expect(analysis.current.metrics.verified_paid_revenue.value).toBe(2_850_000)
    expect(analysis.current.metrics.expected_revenue.value).toBe(3_000_000)
  })

  it('9. a mapping change that reinterprets history needs confirmation, versions and reprocesses', async () => {
    const detail = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}`,
      { token: session.accessToken },
    )
    const next = {
      fieldMaps: detail.body.mapping!.fieldMaps,
      statusMaps: { opportunity: { contract: 'committed', won: 'completed', lost: 'cancelled' } },
    }
    const preview = await call<MappingImpactDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/mapping/preview`,
      {
        token: session.accessToken,
        body: next,
      },
    )
    expect(preview.body).toMatchObject({
      currentVersion: 1,
      affectedRecords: 1,
      changesHistoricalSemantics: true,
    })
    expect(preview.body.changes).toEqual([
      {
        scope: 'status',
        resourceOrType: 'opportunity',
        field: 'lost',
        before: 'lost',
        after: 'cancelled',
      },
    ])
    const unconfirmed = await call(
      api.app,
      'PUT',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/mapping`,
      {
        token: session.accessToken,
        body: { ...next, baseVersion: 1 },
      },
    )
    expect(unconfirmed.status).toBe(409)
    const saved = await call<MappingUpdatedDto>(
      api.app,
      'PUT',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/mapping`,
      {
        token: session.accessToken,
        body: { ...next, baseVersion: 1, confirmHistoricalChange: true },
      },
    )
    expect(saved.body.version).toBe(2)
    expect(saved.body.reprocessJobId).toBeTruthy()
    await runWorker(workspace.id)
    const repo = await api.runtime.store.forWorkspace(workspace.id)
    const d101 = (await repo.listRecords()).find((r) => r.source.providerEntityId === 'D-101')
    expect(d101).toMatchObject({ state: 'cancelled', mappingVersion: 2 })
    const audit = (await repo.listAudit()).map((a) => a.action)
    expect(audit).toEqual(expect.arrayContaining(['mapping_changed', 'reprocess_requested']))
    const history = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}`,
      { token: session.accessToken },
    )
    expect(history.body.mappingHistory.map((m) => m.version)).toEqual([1, 2])
  })

  it('10. full field-mapping edit previews, confirms, versions and reprocesses', async () => {
    const detail = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}`,
      { token: session.accessToken },
    )
    const fieldMaps = structuredClone(detail.body.mapping!.fieldMaps)
    fieldMaps['deals'] = { ...fieldMaps['deals'], label: { path: 'id' } }
    const body = { fieldMaps, statusMaps: detail.body.mapping!.statusMaps }
    const preview = await call<MappingImpactDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/mapping/preview`,
      { token: session.accessToken, body },
    )
    expect(preview.body.changes).toContainEqual({
      scope: 'field',
      resourceOrType: 'deals',
      field: 'label',
      before: null,
      after: '{"path":"id"}',
    })
    expect(preview.body.changesHistoricalSemantics).toBe(true)
    const saved = await call<MappingUpdatedDto>(
      api.app,
      'PUT',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/mapping`,
      {
        token: session.accessToken,
        body: {
          ...body,
          baseVersion: detail.body.mapping!.version,
          confirmHistoricalChange: true,
        },
      },
    )
    expect(saved.body.version).toBe(detail.body.mapping!.version + 1)
    expect(saved.body.reprocessJobId).toBeTruthy()
    await runWorker(workspace.id)
    const after = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}`,
      { token: session.accessToken },
    )
    expect(after.body.mapping!.fieldMaps['deals']?.label).toEqual({ path: 'id' })
    expect(after.body.mappingHistory.at(-1)?.version).toBe(saved.body.version)
  })

  it('11. no provider credential appears in any API response or in plaintext in the database', async () => {
    for (const body of responses) {
      expect(body).not.toContain(CRM_TOKEN)
      expect(body).not.toContain(PAY_KEY)
    }
    const tables = (await pg.db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    )) as unknown as { rows: Array<{ table_name: string }> }
    for (const { table_name } of tables.rows) {
      const dump = JSON.stringify(
        await pg.db.execute(sql`select * from ${sql.identifier(table_name)}`),
      )
      expect(dump, table_name).not.toContain(CRM_TOKEN)
      expect(dump, table_name).not.toContain(PAY_KEY)
    }
    // The provider saw only server-built headers: no AERA session token was forwarded.
    for (const request of [...crm.requests, ...payments.requests]) {
      expect(JSON.stringify(request.headers)).not.toContain(session.accessToken)
      expect(request.headers.cookie).toBeUndefined()
    }
  })

  it('12. rotating credentials recovers an Action Required source', async () => {
    const repo = await api.runtime.store.forWorkspace(workspace.id)
    const current = (await repo.getConnection(sourceA.connection.id))!
    await api.runtime.vault.put(
      repo,
      {
        workspaceId: workspace.id,
        connectionId: current.id,
        providerKey: current.providerKey,
      },
      { token: 'expired-token' },
      new Date().toISOString(),
    )
    await call(api.app, 'POST', `/workspaces/${workspace.id}/connections/${current.id}/sync`, {
      token: session.accessToken,
    })
    await runWorker(workspace.id)
    // A single refusal is re-checked before the source asks for new credentials.
    await runWorker(workspace.id, CREDENTIAL_CONFIRM_DELAY_MS)
    const broken = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${current.id}`,
      { token: session.accessToken },
    )
    expect(broken.body.connection.syncState).toBe('action_required')

    const rotated = await call<ConnectionMutationDto>(
      api.app,
      'PUT',
      `/workspaces/${workspace.id}/connections/${current.id}/credentials`,
      { token: session.accessToken, body: { secrets: { token: CRM_TOKEN } } },
    )
    expect(rotated.status).toBe(200)
    expect(rotated.body.connection.status).toBe('syncing')
    expect(rotated.body.jobId).toBeTruthy()
    const rawCredential = await api.runtime.vault.raw(repo, {
      workspaceId: workspace.id,
      connectionId: current.id,
    })
    expect(rawCredential?.rotatedAt).toBeTruthy()
    await runWorker(workspace.id)
    expect((await repo.getConnection(current.id))?.health.status).toBe('healthy')
  })

  it('13. config editing, explicit recovery and disconnect are complete lifecycle operations', async () => {
    const repo = await api.runtime.store.forWorkspace(workspace.id)
    const detail = await call<ConnectionDetailDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}`,
      { token: session.accessToken },
    )
    const resources = detail.body.source!.resources.map((r, i) =>
      i === 0 ? { ...r, pageSize: 25 } : r,
    )
    const updated = await call<ConnectionMutationDto>(
      api.app,
      'PUT',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/config`,
      {
        token: session.accessToken,
        body: {
          displayName: 'CRM Updated',
          connection: { baseUrl: detail.body.source!.baseUrl, auth: { kind: 'bearer' } },
          resources,
        },
      },
    )
    expect(updated.status).toBe(200)
    expect(updated.body.connection.displayName).toBe('CRM Updated')
    expect(updated.body.jobId).toBeTruthy()
    await runWorker(workspace.id)

    const current = (await repo.getConnection(sourceA.connection.id))!
    await repo.saveConnection({
      ...current,
      health: {
        ...current.health,
        status: 'action_required',
        errorCount: 1,
        lastErrorCode: 'AUTH_EXPIRED',
      },
    })
    const recovered = await call<ConnectionMutationDto>(
      api.app,
      'POST',
      `/workspaces/${workspace.id}/connections/${sourceA.connection.id}/recover`,
      { token: session.accessToken, body: {} },
    )
    expect(recovered.body.connection.status).toBe('syncing')
    expect(recovered.body.jobId).toBeTruthy()
    await runWorker(workspace.id)
    expect((await repo.getConnection(sourceA.connection.id))?.health.status).toBe('healthy')

    const disconnected = await call(
      api.app,
      'DELETE',
      `/workspaces/${workspace.id}/connections/${sourceB.connection.id}`,
      { token: session.accessToken },
    )
    expect(disconnected.status).toBe(204)
    expect(
      await api.runtime.vault.raw(repo, {
        workspaceId: workspace.id,
        connectionId: sourceB.connection.id,
      }),
    ).toBeUndefined()
    const list = await call<ConnectionsDto>(
      api.app,
      'GET',
      `/workspaces/${workspace.id}/connections`,
      { token: session.accessToken },
    )
    expect(list.body.businessSlots).toEqual({ used: 1, max: 3 })
    expect(list.body.connections.map((c) => c.id)).not.toContain(sourceB.connection.id)
  })
})
