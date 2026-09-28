import { aeraTrackingConnector, type TrackingEvent } from '@aera/connector-aera-tracking'
import { ConnectorError, defineConnector } from '@aera/connector-sdk'
import {
  FakeProvider,
  createMockBookingConnector,
  createMockCommerceConnector,
  createMockCrmConnector,
} from '@aera/connector-mock'
import {
  MVP_ENTITLEMENTS,
  defineCapabilities,
  policyFromSuggestions,
  suggestAuthority,
  type Workspace,
} from '@aera/domain'
import { MemoryTenantStore, reprocessMapping, type WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEMO_COMMERCE_REQUIRED_FIELDS, DEMO_MAPPINGS } from './demo'
import { IntegrationRuntime } from './index'

const NOW = new Date('2026-09-24T12:00:00.000Z')
const PERIOD = { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }
const COMPARISON = { from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' }
const AT = '2026-09-10T10:00:00.000Z'
const LATER = '2026-09-11T10:00:00.000Z'

type Setup = {
  runtime: IntegrationRuntime
  repo: WorkspaceRepository
  providers: Record<string, FakeProvider>
}

async function setup(
  sources: Array<'crm' | 'crm2' | 'commerce' | 'booking' | 'tracking'>,
  workspaceId = 'ws_test',
): Promise<Setup> {
  const store = new MemoryTenantStore()
  const runtime = new IntegrationRuntime({ store, now: () => NOW })
  const workspace: Workspace = {
    id: workspaceId,
    name: 'Test',
    baseCurrency: 'RUB',
    timezone: 'UTC',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
  }
  await store.createWorkspace(workspace)
  const repo = await store.forWorkspace(workspaceId)
  const providers: Record<string, FakeProvider> = {}
  for (const source of sources) {
    if (source === 'tracking') {
      await runtime.addConnection(repo, {
        id: 'tracking',
        connector: aeraTrackingConnector,
        kind: 'auxiliary',
        displayName: 'Tracking',
        credentials: {},
        actorId: 'u',
      })
      continue
    }
    const provider = new FakeProvider({ accountName: source, clock: () => new Date(AT) })
    provider.issueToken('t')
    providers[source] = provider
    const connector =
      source === 'commerce'
        ? createMockCommerceConnector(provider)
        : source === 'booking'
          ? createMockBookingConnector(provider)
          : createMockCrmConnector(provider)
    await runtime.addConnection(repo, {
      id: source,
      connector,
      displayName: source,
      credentials: { accessToken: 't', webhookSecret: provider.webhookSecret },
      actorId: 'u',
    })
    const maps =
      source === 'commerce'
        ? DEMO_MAPPINGS.commerce
        : source === 'booking'
          ? DEMO_MAPPINGS.booking
          : DEMO_MAPPINGS.crm
    await runtime.saveMapping(
      repo,
      {
        connectionId: source,
        version: 1,
        createdBy: 'u',
        statusMaps: maps,
        requiredFields: source === 'commerce' ? DEMO_COMMERCE_REQUIRED_FIELDS : [],
      },
      'u',
    )
  }
  if (sources.includes('commerce') && sources.includes('crm')) {
    await repo.saveLinkRule({
      id: 'r1',
      workspaceId,
      fromConnectionId: 'commerce',
      field: 'external_code',
      toConnectionId: 'crm',
      toProviderEntityType: 'deal',
      method: 'exact_external_id',
    })
  }
  await repo.saveAuthority({
    ...policyFromSuggestions(workspaceId, suggestAuthority(await repo.listConnections())),
    confirmed: true,
  })
  return { runtime, repo, providers }
}

async function syncAll({ runtime, repo }: Setup) {
  for (const c of await repo.listConnections())
    if (c.kind === 'business' && c.health.status !== 'disconnected') await runtime.sync(repo, c.id)
}

const analysis = (repo: WorkspaceRepository) =>
  analyzeWorkspace(repo, { period: PERIOD, comparison: COMPARISON, now: NOW })
const rub = (major: number) => major * 100

const advertisingConnector = defineConnector({
  key: 'advertising-metric-test',
  displayName: 'Advertising metric test',
  version: '1.0.0',
  categories: ['advertising'],
  emits: ['ad_performance'],
  authStrategy: { kind: 'none' },
  capabilities: defineCapabilities({ advertisingPerformance: true }),
  async testConnection() {
    return { ok: true, accountDescriptor: 'Ads', capabilities: this.capabilities }
  },
  async startInitialSync(ctx) {
    return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
  },
  async runIncrementalSync() {
    return { events: [], nextCursor: null, hasMore: false }
  },
  async normalize() {
    return []
  },
})

async function addAdvertisingRecord(
  setup: Setup,
  input: {
    id: string
    currency: string
    spendMinor: number
    impressions: number
    clicks: number
    conversions: number
    conversionValueMinor?: number
  },
) {
  if (!(await setup.repo.getConnection('ads'))) {
    await setup.runtime.addConnection(setup.repo, {
      id: 'ads',
      connector: advertisingConnector,
      kind: 'auxiliary',
      displayName: 'Ads',
      credentials: {},
      actorId: 'u',
    })
  }
  await setup.repo.saveRecord({
    id: input.id,
    workspaceId: setup.repo.workspaceId,
    connectionId: 'ads',
    canonicalType: 'ad_performance',
    source: { providerEntityType: 'campaign_performance', providerEntityId: input.id },
    mappingVersion: null,
    attributes: {
      campaignId: 'campaign-1',
      network: 'SEARCH',
      impressions: input.impressions,
      clicks: input.clicks,
      spend: { amountMinor: input.spendMinor, currency: input.currency },
      conversions: input.conversions,
      ...(input.conversionValueMinor !== undefined
        ? {
            conversionValue: {
              amountMinor: input.conversionValueMinor,
              currency: input.currency,
            },
          }
        : {}),
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [
      'campaignId',
      'network',
      'impressions',
      'clicks',
      'spend',
      'conversions',
      'conversionValue',
    ],
    occurredAt: AT,
    updatedAt: AT,
    deleted: false,
    provenance: {
      provider: advertisingConnector.key,
      connectorVersion: advertisingConnector.version,
    },
  })
  const connection = await setup.repo.getConnection('ads')
  if (connection)
    await setup.repo.saveConnection({
      ...connection,
      health: { ...connection.health, status: 'healthy', lastIncrementalSyncAt: NOW.toISOString() },
    })
}

describe('MVP acceptance — multi-source (blueprint §123)', () => {
  it('Workspace 1: one source only produces a correct dashboard and hides unavailable metrics', async () => {
    const s = await setup(['crm'])
    s.providers.crm!.upsert('contact', 'C1', { label: 'A' }, { at: AT })
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(30_000), currency: 'RUB', contact_id: 'C1' },
      { at: AT },
    )
    s.providers.crm!.upsert(
      'deal',
      'D2',
      { status: 'contract', price: rub(10_000), currency: 'RUB' },
      { at: AT },
    )
    await syncAll(s)
    const { current } = await analysis(s.repo)
    expect(current.metrics.completed_outcomes.value).toBe(1)
    expect(current.metrics.expected_revenue.value).toBe(rub(10_000))
    expect(current.metrics.verified_paid_revenue).toMatchObject({
      value: null,
      trust: 'UNAVAILABLE',
      unavailableReason: 'CAPABILITY_MISSING',
    })
    expect(current.metrics.sessions.value).toBeNull()
    expect(current.funnel.map((f) => f.key)).toEqual(['intents', 'committed', 'completed'])
  })

  it('advertising observations produce canonical spend and efficiency metrics without treating ad conversion value as revenue', async () => {
    const s = await setup(['crm'])
    await addAdvertisingRecord(s, {
      id: 'ad-1',
      currency: 'RUB',
      spendMinor: 20_000,
      impressions: 10_000,
      clicks: 500,
      conversions: 25,
      conversionValueMinor: 80_000,
    })
    const { current } = await analysis(s.repo)
    expect(current.metrics.ad_spend).toMatchObject({
      value: 20_000,
      unit: 'money',
      currency: 'RUB',
      trust: 'OBSERVED',
    })
    expect(current.metrics.impressions.value).toBe(10_000)
    expect(current.metrics.clicks.value).toBe(500)
    expect(current.metrics.ctr.value).toBeCloseTo(0.05)
    expect(current.metrics.cpc.value).toBe(40)
    expect(current.metrics.cpm.value).toBe(2_000)
    expect(current.metrics.conversions.value).toBe(25)
    expect(current.metrics.cpa.value).toBe(800)
    expect(current.metrics.conversion_value.value).toBe(80_000)
    expect(current.metrics.verified_paid_revenue.value).toBeNull()
    expect(current.metrics.roas.value).toBeNull()
  })

  it('advertising money stays unavailable when its currency differs from the workspace and no FX policy exists', async () => {
    const s = await setup(['crm'])
    await addAdvertisingRecord(s, {
      id: 'ad-usd',
      currency: 'USD',
      spendMinor: 12_500,
      impressions: 1_000,
      clicks: 100,
      conversions: 10,
      conversionValueMinor: 30_000,
    })
    const { current } = await analysis(s.repo)
    expect(current.metrics.ad_spend).toMatchObject({
      value: null,
      trust: 'UNAVAILABLE',
      unavailableReason: 'CURRENCY_CONVERSION_REQUIRED',
    })
    expect(current.metrics.cpc.unavailableReason).toBe('CURRENCY_CONVERSION_REQUIRED')
    expect(current.metrics.conversion_value.unavailableReason).toBe('CURRENCY_CONVERSION_REQUIRED')
    expect(current.metrics.impressions.value).toBe(1_000)
    expect(current.metrics.clicks.value).toBe(100)
  })

  it('Workspace 2: two complementary sources combine without duplicates', async () => {
    const s = await setup(['crm', 'commerce'])
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(30_000), currency: 'RUB' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'DONE', sum: rub(30_000), currency: 'RUB', external_code: 'D1' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(30_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
    const { current } = await analysis(s.repo)
    expect(current.metrics.completed_outcomes.value).toBe(1)
    expect(current.metrics.verified_paid_revenue.value).toBe(rub(30_000))
    expect(current.metrics.verified_paid_revenue.trust).toBe('VERIFIED')
    const provenance = current.metrics.verified_paid_revenue.provenance
    expect(provenance).toContainEqual(
      expect.objectContaining({ connectionId: 'commerce', role: 'authoritative' }),
    )
    expect(provenance).toContainEqual(
      expect.objectContaining({ connectionId: 'crm', role: 'secondary_validation' }),
    )
  })

  it('Workspace 3: three sources with authority configured and conflicts visible', async () => {
    const s = await setup(['crm', 'commerce', 'booking'])
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(30_000), currency: 'RUB' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'CANCELLED', sum: rub(30_000), currency: 'RUB', external_code: 'D1' },
      { at: AT },
    )
    s.providers.booking!.upsert(
      'appointment',
      'A1',
      { status: 'arrived', price: rub(4_000), currency: 'RUB' },
      { at: AT },
    )
    await syncAll(s)
    const result = await analysis(s.repo)
    expect(result.current.metrics.completed_outcomes.value).toBe(2)
    const conflict = result.current.resolution.conflicts.find((c) => c.concept === 'outcome_state')
    expect(conflict).toMatchObject({
      sourceA: 'crm',
      sourceB: 'commerce',
      resolvedValue: 'completed',
      resolutionPolicy: 'authority',
    })
    expect(result.dataQuality.issues.some((i) => i.section === 'cross_source_conflicts')).toBe(true)
  })

  it('Workspace 4: the same provider connected twice never collides', async () => {
    const s = await setup(['crm', 'crm2'])
    for (const key of ['crm', 'crm2']) {
      s.providers[key]!.upsert(
        'deal',
        'D1',
        { status: 'won', price: rub(10_000), currency: 'RUB' },
        { at: AT },
      )
    }
    await syncAll(s)
    const records = (await s.repo.listRecords()).filter((r) => r.canonicalType === 'opportunity')
    expect(records).toHaveLength(2)
    expect(new Set(records.map((r) => r.id)).size).toBe(2)
    expect((await analysis(s.repo)).current.metrics.completed_outcomes.value).toBe(2)
  })

  it('Workspace 5: a disconnected source degrades metrics instead of zeroing them', async () => {
    const s = await setup(['crm', 'commerce'])
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'DONE', sum: rub(5_000), currency: 'RUB' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(5_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
    s.providers.commerce!.issueToken('t', 'expired')
    s.providers.crm!.upsert(
      'deal',
      'D9',
      { status: 'won', price: rub(1_000), currency: 'RUB' },
      { at: LATER },
    )
    await syncAll(s)
    const commerce = await s.repo.getConnection('commerce')
    expect(commerce?.health.status).toBe('action_required')
    expect((await s.repo.getConnection('crm'))?.health.status).toBe('healthy')
    const { current, dataQuality } = await analysis(s.repo)
    expect(current.metrics.verified_paid_revenue).toMatchObject({
      value: rub(5_000),
      trust: 'DEGRADED',
    })
    expect(
      dataQuality.issues.some((i) => i.code === 'AUTH_EXPIRED' && i.severity === 'critical'),
    ).toBe(true)
  })

  it('Workspace 6: changing source authority recomputes metrics and is auditable', async () => {
    const s = await setup(['crm', 'commerce'])
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(30_000), currency: 'RUB' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'CANCELLED', sum: rub(30_000), currency: 'RUB', external_code: 'D1' },
      { at: AT },
    )
    await syncAll(s)
    expect((await analysis(s.repo)).current.metrics.completed_outcomes.value).toBe(1)
    const policy = (await s.repo.getAuthority())!
    await s.repo.saveAuthority({
      ...policy,
      version: 2,
      order: { ...policy.order, outcome_state: ['commerce', 'crm'] },
    })
    await s.repo.appendAudit({
      id: 'a2',
      actorId: 'owner',
      action: 'authority_changed',
      targetType: 'workspace',
      targetId: 'ws_test',
      at: NOW.toISOString(),
      details: { version: 2 },
    })
    const after = await analysis(s.repo)
    expect(after.current.metrics.completed_outcomes.value).toBe(0)
    expect(after.current.metrics.cancelled_outcomes.value).toBe(1)
    expect((await s.repo.listAudit()).some((a) => a.action === 'authority_changed')).toBe(true)
  })
})

describe('MVP acceptance — financial (blueprint §85, §125)', () => {
  let s: Setup
  beforeEach(async () => {
    s = await setup(['crm', 'commerce'])
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'contract', price: rub(100_000), currency: 'RUB' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'PAID', sum: rub(100_000), currency: 'RUB', external_code: 'D1' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(82_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
  })

  it('keeps expected and verified paid revenue separate; nothing shows 182,000', async () => {
    const { current } = await analysis(s.repo)
    expect(current.metrics.expected_revenue.value).toBe(rub(100_000))
    expect(current.metrics.verified_paid_revenue.value).toBe(rub(82_000))
    const values = Object.values(current.metrics).map((m) => m.value)
    expect(values).not.toContain(rub(182_000))
    expect(
      current.resolution.conflicts.some(
        (c) => c.concept === 'expected_vs_paid' && c.resolutionPolicy === 'kept_separate',
      ),
    ).toBe(true)
  })

  it('does not double count a duplicated payment webhook', async () => {
    s.providers.commerce!.drainWebhooks()
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(82_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: LATER },
    )
    const [webhook] = s.providers.commerce!.drainWebhooks()
    const first = await s.runtime.webhook(s.repo, 'commerce', webhook!)
    const second = await s.runtime.webhook(s.repo, 'commerce', webhook!)
    expect(first.normalized).toBe(1)
    expect(second.duplicates).toBe(1)
    await syncAll(s)
    expect((await analysis(s.repo)).current.metrics.verified_paid_revenue.value).toBe(rub(82_000))
  })

  it('subtracts verified refunds for net verified revenue', async () => {
    s.providers.commerce!.upsert(
      'payment_out',
      'R1',
      { sum: rub(20_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: LATER },
    )
    await syncAll(s)
    const { current } = await analysis(s.repo)
    expect(current.metrics.refunded_revenue.value).toBe(rub(20_000))
    expect(current.metrics.net_verified_revenue).toMatchObject({
      value: rub(62_000),
      trust: 'DERIVED',
    })
  })

  it('never counts unconfirmed or reversed payments as verified', async () => {
    s.providers.commerce!.upsert(
      'payment_in',
      'P2',
      { sum: rub(5_000), currency: 'RUB', order_id: 'O1', confirmed: false },
      { at: LATER },
    )
    s.providers.commerce!.remove('payment_in', 'P1', { at: LATER })
    await syncAll(s)
    expect((await analysis(s.repo)).current.metrics.verified_paid_revenue.value).toBe(0)
  })

  it('does not silently add a foreign-currency payment', async () => {
    s.providers.commerce!.upsert(
      'payment_in',
      'P3',
      { sum: 1_000_00, currency: 'USD', order_id: 'O1', confirmed: true },
      { at: LATER },
    )
    await syncAll(s)
    const { current, dataQuality } = await analysis(s.repo)
    expect(current.metrics.verified_paid_revenue).toMatchObject({
      value: rub(82_000),
      trust: 'DEGRADED',
    })
    expect(dataQuality.issues.some((i) => i.code === 'CURRENCY_MISMATCH')).toBe(true)
  })

  it('attaches a late-arriving payment to its order', async () => {
    const late = await setup(['commerce'])
    late.providers.commerce!.upsert(
      'payment_in',
      'PX',
      { sum: rub(7_000), currency: 'RUB', order_id: 'OX', confirmed: true },
      { at: AT },
    )
    await syncAll(late)
    expect((await analysis(late.repo)).current.unmatchedPaymentCount).toBe(1)
    late.providers.commerce!.upsert(
      'order',
      'OX',
      { state: 'DONE', sum: rub(7_000), currency: 'RUB' },
      { at: LATER },
    )
    await syncAll(late)
    const { current } = await analysis(late.repo)
    expect(current.unmatchedPaymentCount).toBe(0)
    expect(current.funnel.find((f) => f.key === 'paid')?.value).toBe(1)
  })

  it('reprocesses a mapping change deliberately and audits it', async () => {
    const before = await analysis(s.repo)
    expect(before.current.metrics.completed_outcomes.value).toBe(0)
    await s.runtime.saveMapping(
      s.repo,
      {
        connectionId: 'crm',
        version: 2,
        createdBy: 'u',
        statusMaps: { opportunity: { ...DEMO_MAPPINGS.crm.opportunity, contract: 'completed' } },
        requiredFields: [],
      },
      'u',
    )
    expect((await analysis(s.repo)).current.metrics.completed_outcomes.value).toBe(0)
    const result = await reprocessMapping(s.repo, 'crm', 'u', NOW.toISOString(), () => 'audit-1')
    expect(result.changed).toBe(1)
    expect((await analysis(s.repo)).current.metrics.completed_outcomes.value).toBe(1)
    expect((await s.repo.listMappingVersions('crm')).map((m) => m.version)).toEqual([1, 2])
    expect((await s.repo.listAudit()).map((a) => a.action)).toEqual(
      expect.arrayContaining(['mapping_changed', 'reprocess_requested']),
    )
  })
})

describe('MVP acceptance — attribution (blueprint §86, §126)', () => {
  const session = (id: string, extra: Partial<TrackingEvent> = {}): TrackingEvent => ({
    site_key: 'site',
    aera_session_id: id,
    event_id: `ev-${id}-${Object.keys(extra).join('')}`,
    type: 'page_view',
    occurred_at: '2026-09-09T10:00:00.000Z',
    utm: { source: 'yandex', medium: 'cpc' },
    ...extra,
  })

  async function chain(withSession: boolean) {
    const s = await setup(['crm', 'commerce', 'tracking'])
    if (withSession) {
      await s.runtime.ingestTracking(s.repo, 'tracking', [
        session('S1_session'),
        session('S1_session', { type: 'form_submit', aera_lead_id: 'L1' }),
      ])
    }
    s.providers.crm!.upsert(
      'lead',
      'LEAD1',
      { status: 'qualified', aera_lead_id: 'L1' },
      { at: AT },
    )
    s.providers.crm!.upsert(
      'deal',
      'O1',
      { status: 'won', price: rub(50_000), currency: 'RUB', lead_id: 'LEAD1' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      'ORD1',
      { state: 'DONE', sum: rub(50_000), currency: 'RUB', external_code: 'O1' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(50_000), currency: 'RUB', order_id: 'ORD1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
    return analysis(s.repo)
  }

  it('S1 -> L1 -> O1 -> P1: payment is verified and attributed to the session source', async () => {
    const { current } = await chain(true)
    expect(current.metrics.verified_paid_revenue.value).toBe(rub(50_000))
    expect(current.metrics.attributed_verified_revenue).toMatchObject({
      value: rub(50_000),
      trust: 'ATTRIBUTED',
    })
    const outcome = current.resolution.outcomes[0]!
    expect(outcome.attribution).toMatchObject({
      attributionClass: 'VERIFIED_DIRECT_LINK',
      method: 'aera_lead_id',
    })
    expect(current.sources.find((r) => r.channel === 'yandex / cpc')?.verifiedRevenue).toBe(
      rub(50_000),
    )
    expect(
      current.sourceDaily.find(
        (row) => row.date === '2026-09-10' && row.channel === 'yandex / cpc',
      ),
    ).toMatchObject({
      intents: 1,
      committed: 1,
      completed: 1,
      verifiedRevenue: rub(50_000),
      leadToCompletedRate: 1,
    })
    expect(current.metrics.revenue_attribution_coverage.value).toBe(1)
  })

  it('without S1: payment stays verified, is not attributed, and coverage drops', async () => {
    const { current } = await chain(false)
    expect(current.metrics.verified_paid_revenue.value).toBe(rub(50_000))
    expect(current.metrics.attributed_verified_revenue.value).toBe(0)
    expect(current.metrics.revenue_attribution_coverage.value).toBe(0)
  })

  it('ambiguous identifiers (multiple possible sessions) stay UNATTRIBUTED', async () => {
    const s = await setup(['crm', 'tracking'])
    await s.runtime.ingestTracking(s.repo, 'tracking', [
      session('S_A_session', { aera_lead_id: 'L-dup', type: 'form_submit' }),
      session('S_B_session', { aera_lead_id: 'L-dup', type: 'form_submit' }),
    ])
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(1_000), currency: 'RUB', aera_lead_id: 'L-dup' },
      { at: AT },
    )
    await syncAll(s)
    const { current } = await analysis(s.repo)
    expect(current.resolution.outcomes[0]!.attribution?.attributionClass).toBe('UNATTRIBUTED')
    expect(current.resolution.outcomes[0]!.attribution?.evidence).toContain('ambiguous_identifier')
  })
})

describe('MVP acceptance — data quality (blueprint §127)', () => {
  it('a disappeared mapped field raises a high issue and degrades the metric instead of zeroing it', async () => {
    const s = await setup(['commerce'])
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'DONE', sum: rub(5_000), currency: 'RUB' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(5_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P2',
      { sum: rub(1_000), order_id: 'O1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
    const { current, dataQuality, insights } = await analysis(s.repo)
    const issue = dataQuality.issues.find((i) => i.code === 'PROVIDER_SCHEMA_CHANGED')
    expect(issue).toMatchObject({
      severity: 'high',
      recommendedActionKey: 'dq.action.reviewMapping',
    })
    expect(current.metrics.verified_paid_revenue).toMatchObject({
      value: rub(5_000),
      trust: 'DEGRADED',
    })
    expect(insights.some((i) => i.type === 'SCHEMA_MAPPING_BROKEN')).toBe(true)
  })

  it('expired auth marks only that connection Action Required; others continue', async () => {
    const s = await setup(['crm', 'booking'])
    s.providers.booking!.issueToken('t', 'expired')
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(1_000), currency: 'RUB' },
      { at: AT },
    )
    await syncAll(s)
    expect((await s.repo.getConnection('booking'))?.health.status).toBe('action_required')
    expect((await s.repo.getConnection('crm'))?.health.status).toBe('healthy')
    expect((await s.repo.listRecords()).some((r) => r.connectionId === 'crm')).toBe(true)
  })

  it('unmapped native statuses are flagged, never guessed', async () => {
    const s = await setup(['booking'])
    s.providers.booking!.upsert(
      'appointment',
      'A1',
      { status: 'waitlisted', price: rub(1_000), currency: 'RUB' },
      { at: AT },
    )
    await syncAll(s)
    const records = await s.repo.listRecords()
    expect(records.find((r) => r.source.providerEntityId === 'A1')?.state).toBe('unknown')
    expect(
      (await s.repo.listDataQualityIssues()).some(
        (i) => i.code === 'MAPPING_REQUIRED' && i.messageParams.nativeStatus === 'waitlisted',
      ),
    ).toBe(true)
  })
})

describe('MVP acceptance — security (blueprint §57, §58, §128)', () => {
  it('workspace repositories cannot read or write another tenant', async () => {
    const store = new MemoryTenantStore()
    const base = {
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    }
    await store.createWorkspace({ id: 'A', name: 'A', ...base })
    await store.createWorkspace({ id: 'B', name: 'B', ...base })
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const a = await store.forWorkspace('A')
    const b = await store.forWorkspace('B')
    const provider = new FakeProvider({ accountName: 'x' })
    provider.issueToken('t')
    await runtime.addConnection(a, {
      id: 'shared-id',
      connector: createMockCrmConnector(provider),
      displayName: 'x',
      credentials: { accessToken: 't' },
      actorId: 'u',
    })
    expect(await b.listConnections()).toEqual([])
    expect(await b.getConnection('shared-id')).toBeUndefined()
    const [connection] = await a.listConnections()
    await expect(b.saveConnection(connection!)).rejects.toThrow(/Cross-workspace/)
    await expect(store.forWorkspace('C')).rejects.toThrow()
  })

  it('credentials are encrypted at rest and bound to their tenant', async () => {
    const s = await setup(['crm'])
    const raw = (await s.runtime.vault.raw(s.repo, {
      workspaceId: 'ws_test',
      connectionId: 'crm',
    }))!
    expect(JSON.stringify(raw)).not.toContain('"t"')
    expect(raw.ciphertext).toBeTruthy()
    await expect(
      s.runtime.vault.get(s.repo, { workspaceId: 'other', connectionId: 'crm' }),
    ).rejects.toThrow(/Cross-workspace/)
    const connection = await s.repo.getConnection('crm')
    expect(JSON.stringify(connection)).not.toMatch(/accessToken|webhookSecret/)
  })

  it('refreshes expiring OAuth credentials inside the durable sync lifecycle', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id: 'ws_oauth',
      name: 'OAuth',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const refreshEvents: Array<{
      providerKey: string
      result: string
      errorCode: string | null
      durationMs: number
    }> = []
    const runtime = new IntegrationRuntime({
      store,
      now: () => NOW,
      onCredentialRefresh: (event) => refreshEvents.push(event),
    })
    const repo = await store.forWorkspace('ws_oauth')
    const rotatedExpiry = new Date(NOW.getTime() + 30 * 60_000).toISOString()
    let refreshes = 0
    const connector = defineConnector({
      key: 'oauth-refresh-test',
      displayName: 'OAuth refresh test',
      version: '1.0.0',
      categories: ['crm'],
      emits: [],
      authStrategy: { kind: 'oauth2', scopes: ['read'] },
      capabilities: defineCapabilities({ polling: true, incrementalSync: true }),
      async testConnection() {
        return { ok: true, accountDescriptor: 'test', capabilities: this.capabilities }
      },
      async refreshCredentials(ctx) {
        refreshes += 1
        expect(ctx.credentials.refreshToken).toBe('refresh-old')
        return {
          credentials: { accessToken: 'access-new', refreshToken: 'refresh-new' },
          expiresAt: rotatedExpiry,
          grantedScopes: ['read'],
        }
      },
      async startInitialSync(ctx) {
        return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
      },
      async runIncrementalSync(ctx) {
        if (ctx.credentials.accessToken !== 'access-new')
          throw new Error('stale token reached sync')
        return { events: [], nextCursor: null, hasMore: false }
      },
      async normalize() {
        return []
      },
    })
    await runtime.addConnection(repo, {
      id: 'oauth',
      connector,
      displayName: 'OAuth',
      credentials: { accessToken: 'access-old', refreshToken: 'refresh-old' },
      credentialExpiresAt: new Date(NOW.getTime() - 1_000).toISOString(),
      actorId: 'u',
    })

    const { job } = await runtime.sync(repo, 'oauth')
    expect(job.state).toBe('succeeded')
    expect(refreshes).toBe(1)
    expect(refreshEvents).toEqual([
      expect.objectContaining({
        providerKey: 'oauth-refresh-test',
        result: 'success',
        errorCode: null,
      }),
    ])
    expect(
      await runtime.vault.get(repo, { workspaceId: 'ws_oauth', connectionId: 'oauth' }),
    ).toEqual({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
    })
    expect(
      (await runtime.vault.raw(repo, { workspaceId: 'ws_oauth', connectionId: 'oauth' }))
        ?.expiresAt,
    ).toBe(rotatedExpiry)
    expect((await repo.getConnection('oauth'))?.health.tokenExpiresAt).toBe(rotatedExpiry)
    const audit = (await repo.listAudit()).find((entry) => entry.action === 'token_refreshed')
    expect(audit?.details).toMatchObject({
      providerKey: 'oauth-refresh-test',
      expiresAt: rotatedExpiry,
    })
    expect(JSON.stringify(audit)).not.toMatch(/access-new|refresh-new|refresh-old/)
  })

  it('reports OAuth credential refresh failures to the observer without leaking secrets', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id: 'ws_oauth_fail',
      name: 'OAuth fail',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const refreshEvents: Array<{
      providerKey: string
      result: string
      errorCode: string | null
      durationMs: number
    }> = []
    const runtime = new IntegrationRuntime({
      store,
      now: () => NOW,
      onCredentialRefresh: (event) => refreshEvents.push(event),
    })
    const repo = await store.forWorkspace('ws_oauth_fail')
    const connector = defineConnector({
      key: 'oauth-refresh-fail',
      displayName: 'OAuth refresh fail',
      version: '1.0.0',
      categories: ['crm'],
      emits: [],
      authStrategy: { kind: 'oauth2', scopes: ['read'] },
      capabilities: defineCapabilities({ polling: true, incrementalSync: true }),
      async testConnection() {
        return { ok: true, accountDescriptor: 'test', capabilities: this.capabilities }
      },
      async refreshCredentials() {
        throw new ConnectorError('AUTH_REVOKED', 'refresh token revoked')
      },
      async startInitialSync(ctx) {
        return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
      },
      async runIncrementalSync() {
        return { events: [], nextCursor: null, hasMore: false }
      },
      async normalize() {
        return []
      },
    })
    await runtime.addConnection(repo, {
      id: 'oauth-fail',
      connector,
      displayName: 'OAuth fail',
      credentials: { accessToken: 'access-old', refreshToken: 'refresh-secret' },
      credentialExpiresAt: new Date(NOW.getTime() - 1_000).toISOString(),
      actorId: 'u',
    })

    const { job } = await runtime.sync(repo, 'oauth-fail')
    expect(job.state).toBe('auth_required')
    expect(refreshEvents).toEqual([
      expect.objectContaining({
        providerKey: 'oauth-refresh-fail',
        result: 'error',
        errorCode: 'AUTH_REVOKED',
      }),
    ])
    expect(JSON.stringify(refreshEvents)).not.toContain('refresh-secret')
  })

  it('completes OAuth once, encrypts tokens, records scopes, and queues initial sync', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(
      {
        id: 'ws_install',
        name: 'OAuth install',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      },
      'owner',
    )
    const expiry = new Date(NOW.getTime() + 30 * 60_000).toISOString()
    const connector = defineConnector({
      key: 'oauth-install-test',
      displayName: 'OAuth install test',
      version: '1.0.0',
      categories: ['crm'],
      emits: [],
      authStrategy: { kind: 'oauth2', scopes: ['crm.read'] },
      capabilities: defineCapabilities({ polling: true, incrementalSync: true }),
      getAuthorizationUrl({ redirectUri, state }) {
        const url = new URL('https://provider.example/authorize')
        url.searchParams.set('redirect_uri', redirectUri)
        url.searchParams.set('state', state)
        return url.toString()
      },
      async exchangeAuthorizationCode({ code, redirectUri }) {
        expect(code).toBe('auth-code')
        expect(redirectUri).toBe(
          'https://api.example/v1/integrations/oauth/oauth-install-test/callback',
        )
        return {
          credentials: { accessToken: 'access-secret', refreshToken: 'refresh-secret' },
          expiresAt: expiry,
          grantedScopes: ['crm.read'],
          accountDescriptor: 'Portal 42',
          config: { externalAccountId: '42' },
        }
      },
      async testConnection() {
        return { ok: true, accountDescriptor: 'Portal 42', capabilities: this.capabilities }
      },
      async startInitialSync(ctx) {
        return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
      },
      async runIncrementalSync() {
        return { events: [], nextCursor: null, hasMore: false }
      },
      async normalize() {
        return []
      },
    })
    const runtime = new IntegrationRuntime({
      store,
      now: () => NOW,
      providerResolver: (key) => (key === connector.key ? connector : undefined),
    })
    const repo = await store.forWorkspace('ws_install')
    const redirectUri = 'https://api.example/v1/integrations/oauth/oauth-install-test/callback'
    const started = await runtime.beginOAuth(repo, {
      providerKey: connector.key,
      actorId: 'owner',
      redirectUri,
    })
    const state = new URL(started.authorizationUrl).searchParams.get('state')
    expect(state).toBeTruthy()

    const completed = await runtime.completeOAuth({
      providerKey: connector.key,
      state: state!,
      code: 'auth-code',
      redirectUri,
    })
    expect(completed.connection).toMatchObject({
      providerKey: connector.key,
      accountDescriptor: 'Portal 42',
      health: { tokenExpiresAt: expiry },
    })
    expect(completed.job.state).toBe('queued')
    expect(
      await runtime.vault.get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: completed.connection.id,
      }),
    ).toEqual({ accessToken: 'access-secret', refreshToken: 'refresh-secret' })
    const raw = await runtime.vault.raw(repo, {
      workspaceId: repo.workspaceId,
      connectionId: completed.connection.id,
    })
    expect(JSON.stringify(raw)).not.toMatch(/access-secret|refresh-secret/)
    expect(completed.connection.config).toMatchObject({
      externalAccountId: '42',
      requestedScopes: ['crm.read'],
      grantedScopes: ['crm.read'],
    })
    const audit = (await repo.listAudit()).find((item) => item.action === 'oauth_authorized')
    expect(audit?.details).toMatchObject({
      providerKey: connector.key,
      requestedScopes: 'crm.read',
      grantedScopes: 'crm.read',
    })
    expect(JSON.stringify(audit)).not.toMatch(/access-secret|refresh-secret/)

    await expect(
      runtime.completeOAuth({
        providerKey: connector.key,
        state: state!,
        code: 'auth-code',
        redirectUri,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID' })
  })

  it('creates advertising OAuth connections as auxiliary and does not consume business slots', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(
      {
        id: 'ws_ad_oauth',
        name: 'Advertising OAuth',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: { ...MVP_ENTITLEMENTS, maxBusinessConnections: 1 },
      },
      'owner',
    )
    const repo = await store.forWorkspace('ws_ad_oauth')
    const businessProvider = new FakeProvider({ accountName: 'crm', clock: () => NOW })
    businessProvider.issueToken('t')
    const business = createMockCrmConnector(businessProvider)
    const seedRuntime = new IntegrationRuntime({ store, now: () => NOW })
    await seedRuntime.addConnection(repo, {
      id: 'business-full',
      connector: business,
      displayName: 'CRM',
      credentials: { accessToken: 't', webhookSecret: businessProvider.webhookSecret },
      actorId: 'owner',
    })

    const connector = defineConnector({
      key: 'advertising-oauth-test',
      displayName: 'Advertising OAuth test',
      version: '1.0.0',
      categories: ['advertising'],
      emits: [],
      authStrategy: { kind: 'oauth2', scopes: ['ads.read'] },
      capabilities: defineCapabilities({ advertisingPerformance: true, polling: true }),
      getAuthorizationUrl({ redirectUri, state }) {
        const url = new URL('https://ads.example/authorize')
        url.searchParams.set('redirect_uri', redirectUri)
        url.searchParams.set('state', state)
        return url.toString()
      },
      async exchangeAuthorizationCode() {
        return {
          credentials: { accessToken: 'ad-access', refreshToken: 'ad-refresh' },
          expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
          grantedScopes: ['ads.read'],
          accountDescriptor: 'Ads 42',
        }
      },
      async testConnection() {
        return { ok: true, accountDescriptor: 'Ads 42', capabilities: this.capabilities }
      },
      async startInitialSync(ctx) {
        return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
      },
      async runIncrementalSync() {
        return { events: [], nextCursor: null, hasMore: false }
      },
      async normalize() {
        return []
      },
    })
    const runtime = new IntegrationRuntime({
      store,
      now: () => NOW,
      providerResolver: (key) => (key === connector.key ? connector : undefined),
    })
    const redirectUri = 'https://api.example/v1/integrations/oauth/advertising-oauth-test/callback'
    const started = await runtime.beginOAuth(repo, {
      providerKey: connector.key,
      actorId: 'owner',
      redirectUri,
    })
    const state = new URL(started.authorizationUrl).searchParams.get('state')!
    const completed = await runtime.completeOAuth({
      providerKey: connector.key,
      state,
      code: 'ad-code',
      redirectUri,
    })

    expect(completed.connection.kind).toBe('auxiliary')
    expect((await repo.listConnections()).filter((item) => item.kind === 'business')).toHaveLength(
      1,
    )
  })

  it('invalid webhook signatures are rejected', async () => {
    const s = await setup(['commerce'])
    s.providers.commerce!.upsert('order', 'O1', { state: 'NEW', sum: 1, currency: 'RUB' })
    const [request] = s.providers.commerce!.drainWebhooks()
    await expect(
      s.runtime.webhook(s.repo, 'commerce', {
        ...request!,
        body: request!.body.replace('NEW', 'DONE'),
      }),
    ).rejects.toMatchObject({
      code: 'WEBHOOK_SIGNATURE_INVALID',
    })
  })

  it('enforces the 3 business-source limit server-side while auxiliary sources stay free', async () => {
    const s = await setup(['crm', 'commerce', 'booking', 'tracking'])
    const provider = new FakeProvider({ accountName: 'fourth' })
    await expect(
      s.runtime.addConnection(s.repo, {
        connector: createMockCrmConnector(provider),
        displayName: '4th',
        credentials: {},
        actorId: 'u',
      }),
    ).rejects.toThrow(/limit/)
    expect((await s.repo.listConnections()).filter((c) => c.kind === 'business')).toHaveLength(3)
  })
})
