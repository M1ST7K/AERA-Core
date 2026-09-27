import { aeraTrackingConnector, type TrackingEvent } from '@aera/connector-aera-tracking'
import { defineConnector } from '@aera/connector-sdk'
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
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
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
