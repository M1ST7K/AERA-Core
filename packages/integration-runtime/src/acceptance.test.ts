import { aeraTrackingConnector, type TrackingEvent } from '@aera/connector-aera-tracking'
import {
  FakeProvider,
  createMockBookingConnector,
  createMockCommerceConnector,
  createMockCrmConnector,
} from '@aera/connector-mock'
import { createRestConnector, parseRestConfig, restCapabilities } from '@aera/connector-rest'
import {
  connectionKindFor,
  MVP_ENTITLEMENTS,
  policyFromSuggestions,
  suggestAuthority,
  type Workspace,
} from '@aera/domain'
import {
  CREDENTIAL_CONFIRM_DELAY_MS,
  MemoryTenantStore,
  reprocessMapping,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEMO_COMMERCE_REQUIRED_FIELDS, DEMO_MAPPINGS } from './demo'
import { IntegrationRuntime } from './index'
import { runDueSyncJobs } from './jobs'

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

/** Runs the queued re-check of a first credential refusal once its confirmation delay passes. */
async function recheckRefusals({ runtime, repo }: Setup) {
  const at = new Date(NOW.getTime() + CREDENTIAL_CONFIRM_DELAY_MS)
  await runDueSyncJobs(runtime, repo, { limit: 10, now: () => at })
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
    // A single refusal is re-checked before anyone is asked to reconnect.
    expect((await s.repo.getConnection('commerce'))?.health.status).toBe('degraded')
    await recheckRefusals(s)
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
    // A single refusal is re-checked before anyone is asked to reconnect.
    expect((await s.repo.getConnection('booking'))?.health.status).toBe('degraded')
    await recheckRefusals(s)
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

  it('keeps a generic webhook unverified until an authenticated event is normalized', async () => {
    const s = await setup([])
    const provider = new FakeProvider({ accountName: 'tilda-standin', clock: () => NOW })
    provider.issueToken('t')
    const connector = {
      ...createMockCommerceConnector(provider),
      key: 'generic-webhook',
    }
    await s.runtime.addConnection(s.repo, {
      id: 'unverified_webhook',
      connector,
      kind: 'auxiliary',
      displayName: 'Tilda',
      credentials: { accessToken: 't', webhookSecret: provider.webhookSecret },
      actorId: 'u',
    })
    expect((await s.repo.getConnection('unverified_webhook'))?.health).toMatchObject({
      status: 'action_required',
      errorCount: 0,
    })
    provider.upsert('order', 'O1', { state: 'NEW', sum: 10, currency: 'RUB' })
    const [request] = provider.drainWebhooks()
    await expect(
      s.runtime.webhook(s.repo, 'unverified_webhook', {
        ...request!,
        body: request!.body.replace('NEW', 'DONE'),
      }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_SIGNATURE_INVALID' })
    expect((await s.repo.getConnection('unverified_webhook'))?.health.status).toBe(
      'action_required',
    )

    const stats = await s.runtime.webhook(s.repo, 'unverified_webhook', request!)
    expect(stats.normalized).toBeGreaterThan(0)
    expect((await s.repo.getConnection('unverified_webhook'))?.health).toMatchObject({
      status: 'healthy',
      lastWebhookAt: NOW.toISOString(),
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

describe('MVP acceptance — ad spend (ADR-018)', () => {
  const spendConfig = parseRestConfig({
    baseUrl: 'https://ads.example.com',
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'spend',
        entityType: 'marketing_performance',
        path: '/report',
        responseRoot: 'rows',
        idPath: 'date',
        idSuffixPaths: ['campaign'],
        createdAtPath: 'date',
      },
    ],
  })
  const spendMaps = (utm: boolean) => ({
    spend: {
      amount: { path: 'cost', unit: 'major' as const },
      currency: { path: 'currency' },
      campaignId: { path: 'campaign' },
      campaignName: { path: 'name' },
      ...(utm ? { utm: { campaign: { path: 'campaign' }, source: { fixed: 'yandex' } } } : {}),
    },
  })
  type Row = { date: string; campaign: string; name: string; cost: string; currency: string }

  async function addAdSource(s: Setup, rows: Row[], options: { id?: string; utm?: boolean } = {}) {
    if (!spendConfig.ok) throw new Error('invalid ad config')
    const fieldMaps = spendMaps(options.utm ?? false)
    const capabilities = restCapabilities(spendConfig.value, fieldMaps)
    const id = options.id ?? 'ads'
    const connection = await s.runtime.addConnection(s.repo, {
      id,
      connector: createRestConnector({
        config: spendConfig.value,
        capabilities,
        transport: async () => ({
          status: 200,
          headers: {},
          body: { rows },
          bytes: 0,
          durationMs: 1,
        }),
      }),
      kind: connectionKindFor(capabilities),
      displayName: 'Ads',
      credentials: { token: 't' },
      actorId: 'u',
      config: spendConfig.value as unknown as Record<string, unknown>,
      mapping: { statusMaps: {}, fieldMaps, requiredFields: [] },
    })
    await s.runtime.sync(s.repo, id)
    return connection
  }

  const day = (d: string) => `2026-09-${d}`

  it('without a spend source, spend metrics are unknown (—), never 0', async () => {
    const s = await setup(['crm', 'commerce'])
    await syncAll(s)
    const { current } = await analysis(s.repo)
    for (const key of ['ad_spend', 'cost_per_lead', 'cac', 'romi'] as const)
      expect(current.metrics[key], key).toMatchObject({
        value: null,
        trust: 'UNAVAILABLE',
        unavailableReason: 'SPEND_SOURCE_NOT_CONNECTED',
      })
    expect(current.campaigns).toEqual([])
  })

  it('an ad platform is auxiliary: it never takes one of the three business slots', async () => {
    const s = await setup(['crm', 'crm2', 'commerce'])
    const ads = await addAdSource(s, [])
    expect(ads.kind).toBe('auxiliary')
    expect(ads.capabilities.adSpend).toBe(true)
  })

  it('computes spend, cost per lead, CAC and ROMI from verified paid revenue only', async () => {
    const s = await setup(['crm', 'commerce'])
    s.providers.crm!.upsert('contact', 'C1', { label: 'A' }, { at: AT })
    s.providers.crm!.upsert('lead', 'L1', { status: 'qualified', contact_id: 'C1' }, { at: AT })
    s.providers.crm!.upsert('lead', 'L2', { status: 'qualified' }, { at: AT })
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(100_000), currency: 'RUB', lead_id: 'L1', contact_id: 'C1' },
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
      { sum: rub(60_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
    await addAdSource(s, [
      { date: day('05'), campaign: '42', name: 'Поиск', cost: '8000.00', currency: 'RUB' },
      { date: day('06'), campaign: '42', name: 'Поиск', cost: '4000.00', currency: 'RUB' },
      // Outside the period: never counted.
      { date: '2026-08-20', campaign: '42', name: 'Поиск', cost: '9999.00', currency: 'RUB' },
    ])
    const { current, comparison } = await analysis(s.repo)
    const m = current.metrics
    expect(m.ad_spend).toMatchObject({ value: rub(12_000), trust: 'VERIFIED', unit: 'money' })
    expect(m.ad_spend.revenueType).toBeUndefined()
    expect(m.cost_per_lead).toMatchObject({ value: rub(6_000), trust: 'DERIVED' })
    expect(m.cac).toMatchObject({ value: rub(12_000), trust: 'DERIVED' })
    // (60,000 paid − 12,000 spend) / 12,000; the 100,000 expected never enters ROMI.
    expect(m.romi).toMatchObject({ value: 4, trust: 'DERIVED', unit: 'ratio' })
    expect(comparison.metrics.ad_spend.value).toBe(rub(9_999))
    // No UTM declared: per-campaign return is unknown, not 0.
    expect(current.campaigns).toEqual([
      expect.objectContaining({
        campaignId: '42',
        name: 'Поиск',
        spend: rub(12_000),
        attributedRevenue: null,
        romi: null,
      }),
    ])
  })

  it('spend in another currency is never converted: the spend metrics degrade', async () => {
    const s = await setup(['crm'])
    await syncAll(s)
    await addAdSource(s, [
      { date: day('05'), campaign: '1', name: 'A', cost: '100.00', currency: 'RUB' },
      { date: day('05'), campaign: '2', name: 'B', cost: '50.00', currency: 'USD' },
    ])
    const { current } = await analysis(s.repo)
    expect(current.metrics.ad_spend).toMatchObject({ value: rub(100), trust: 'DEGRADED' })
  })

  it('per-campaign ROMI only through deterministic UTM attribution', async () => {
    const s = await setup(['crm', 'commerce', 'tracking'])
    await s.runtime.ingestTracking(s.repo, 'tracking', [
      {
        site_key: 'site',
        aera_session_id: 'S1_session',
        event_id: 'ev-s1',
        type: 'form_submit',
        occurred_at: '2026-09-09T10:00:00.000Z',
        utm: { source: 'yandex', medium: 'cpc', campaign: '42' },
        aera_lead_id: 'AL1',
      },
    ])
    s.providers.crm!.upsert('lead', 'L1', { status: 'qualified', aera_lead_id: 'AL1' }, { at: AT })
    s.providers.crm!.upsert(
      'deal',
      'D1',
      { status: 'won', price: rub(50_000), currency: 'RUB', lead_id: 'L1' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      'O1',
      { state: 'DONE', sum: rub(50_000), currency: 'RUB', external_code: 'D1' },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      'P1',
      { sum: rub(50_000), currency: 'RUB', order_id: 'O1', confirmed: true },
      { at: AT },
    )
    await syncAll(s)
    await addAdSource(
      s,
      [
        { date: day('05'), campaign: '42', name: 'Поиск', cost: '10000.00', currency: 'RUB' },
        { date: day('05'), campaign: '77', name: 'РСЯ', cost: '5000.00', currency: 'RUB' },
      ],
      { utm: true },
    )
    const { current } = await analysis(s.repo)
    const byId = Object.fromEntries(current.campaigns.map((c) => [c.campaignId, c]))
    expect(byId['42']).toMatchObject({ attributedRevenue: rub(50_000), romi: 4 })
    expect(byId['77']).toMatchObject({ attributedRevenue: 0, romi: -1 })
    expect(current.metrics.romi.value).toBeCloseTo((rub(50_000) - rub(15_000)) / rub(15_000))
  })

  it('two campaigns claiming the same UTM value are ambiguous and get no revenue', async () => {
    const s = await setup(['crm', 'tracking'])
    await syncAll(s)
    await addAdSource(
      s,
      [
        { date: day('05'), campaign: '42', name: 'A', cost: '10.00', currency: 'RUB' },
        { date: day('05'), campaign: '42', name: 'A', cost: '10.00', currency: 'RUB' },
      ],
      { utm: true },
    )
    await addAdSource(
      s,
      [{ date: day('05'), campaign: '42', name: 'B', cost: '10.00', currency: 'RUB' }],
      { id: 'ads2', utm: true },
    )
    const { current } = await analysis(s.repo)
    expect(current.campaigns).toHaveLength(2)
    expect(current.campaigns.every((c) => c.attributedRevenue === null && c.romi === null)).toBe(
      true,
    )
  })
})

describe('CAC per ad account, channel and campaign', () => {
  const config = parseRestConfig({
    baseUrl: 'https://ads.example.com',
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'spend',
        entityType: 'marketing_performance',
        path: '/report',
        responseRoot: 'rows',
        idPath: 'date',
        idSuffixPaths: ['campaign'],
        createdAtPath: 'date',
      },
    ],
  })
  type Row = { date: string; campaign: string; cost: string }

  async function addCabinet(
    s: Setup,
    id: string,
    rows: Row[],
    options: { account?: string; utmCampaign?: boolean; source?: string; medium?: string } = {},
  ) {
    if (!config.ok) throw new Error('invalid ad config')
    const utm = {
      ...(options.utmCampaign ? { campaign: { path: 'campaign' } } : {}),
      ...(options.source ? { source: { fixed: options.source } } : {}),
      ...(options.medium ? { medium: { fixed: options.medium } } : {}),
    }
    const fieldMaps = {
      spend: {
        amount: { path: 'cost', unit: 'major' as const },
        currency: { fixed: 'RUB' },
        campaignId: { path: 'campaign' },
        ...(options.account ? { adAccountId: { fixed: options.account } } : {}),
        ...(Object.keys(utm).length ? { utm } : {}),
      },
    }
    const capabilities = restCapabilities(config.value, fieldMaps)
    await s.runtime.addConnection(s.repo, {
      id,
      connector: createRestConnector({
        config: config.value,
        capabilities,
        transport: async () => ({
          status: 200,
          headers: {},
          body: { rows },
          bytes: 0,
          durationMs: 1,
        }),
      }),
      kind: connectionKindFor(capabilities),
      // The same display name on purpose: it never identifies an account.
      displayName: 'Реклама',
      credentials: { token: 't' },
      actorId: 'u',
      config: config.value as unknown as Record<string, unknown>,
      mapping: { statusMaps: {}, fieldMaps, requiredFields: [] },
    })
    await s.runtime.sync(s.repo, id)
  }

  async function paidCustomerFromCampaign(s: Setup, n: string, campaign: string, sum: number) {
    await s.runtime.ingestTracking(s.repo, 'tracking', [
      {
        site_key: 'site',
        aera_session_id: `S${n}_session`,
        event_id: `ev-${n}`,
        type: 'form_submit',
        occurred_at: '2026-09-09T10:00:00.000Z',
        utm: { source: 'yandex', medium: 'cpc', campaign },
        aera_lead_id: `AL${n}`,
      },
    ])
    s.providers.crm!.upsert('contact', `C${n}`, { label: `Клиент ${n}` }, { at: AT })
    s.providers.crm!.upsert(
      'lead',
      `L${n}`,
      { status: 'qualified', aera_lead_id: `AL${n}`, contact_id: `C${n}` },
      { at: AT },
    )
    s.providers.crm!.upsert(
      'deal',
      `D${n}`,
      { status: 'won', price: rub(sum), currency: 'RUB', lead_id: `L${n}`, contact_id: `C${n}` },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'order',
      `O${n}`,
      { state: 'DONE', sum: rub(sum), currency: 'RUB', external_code: `D${n}` },
      { at: AT },
    )
    s.providers.commerce!.upsert(
      'payment_in',
      `P${n}`,
      { sum: rub(sum), currency: 'RUB', order_id: `O${n}`, confirmed: true },
      { at: AT },
    )
  }

  it('divides each slice’s own spend by customers acquired through it', async () => {
    const s = await setup(['crm', 'commerce', 'tracking'])
    await paidCustomerFromCampaign(s, '1', '42', 50_000)
    await paidCustomerFromCampaign(s, '2', '42', 30_000)
    await syncAll(s)
    await addCabinet(
      s,
      'ads',
      [
        { date: '2026-09-05', campaign: '42', cost: '10000.00' },
        { date: '2026-09-05', campaign: '77', cost: '5000.00' },
      ],
      { account: 'acc-1', utmCampaign: true, source: 'yandex', medium: 'cpc' },
    )
    const { current } = await analysis(s.repo)
    const row = (dimension: string, key: string) =>
      current.cac.rows.find((r) => r.dimension === dimension && r.key === key)
    expect(current.cac.formulaVersion).toBe(1)
    expect(row('campaign', 'ads::42')).toMatchObject({
      spend: rub(10_000),
      acquired: 2,
      cac: rub(5_000),
      externalAccountId: 'acc-1',
      channelKey: 'yandex / cpc',
      availability: 'available',
    })
    expect(row('campaign', 'ads::77')).toMatchObject({
      spend: rub(5_000),
      acquired: 0,
      cac: null,
      unavailableReason: 'NO_ACQUISITIONS',
    })
    expect(row('account', 'ads::acc-1')).toMatchObject({
      connectionId: 'ads',
      externalAccountId: 'acc-1',
      channelKey: 'yandex / cpc',
      spend: rub(15_000),
      acquired: 2,
      cac: rub(7_500),
    })
    expect(row('channel', 'yandex / cpc')).toMatchObject({
      spend: rub(15_000),
      acquired: 2,
      cac: rub(7_500),
    })
  })

  it('never divides by a surrogate when acquisitions cannot be linked to the spend', async () => {
    const s = await setup(['crm', 'commerce', 'tracking'])
    await paidCustomerFromCampaign(s, '1', '42', 50_000)
    await syncAll(s)
    // No utm_campaign link and no declared channel.
    await addCabinet(s, 'ads', [{ date: '2026-09-05', campaign: '42', cost: '10000.00' }])
    // Same display name, other account: a separate row.
    await addCabinet(s, 'ads2', [{ date: '2026-09-05', campaign: '9', cost: '100.00' }], {
      account: 'acc-2',
    })
    const { current } = await analysis(s.repo)
    const accounts = current.cac.rows.filter((r) => r.dimension === 'account')
    expect(accounts.map((r) => r.key).sort()).toEqual(['ads2::acc-2', 'ads::'])
    for (const r of accounts)
      expect(r).toMatchObject({
        acquired: null,
        cac: null,
        unavailableReason: 'ACQUISITION_NOT_LINKED',
      })
    expect(current.cac.rows.find((r) => r.key === 'ads::42')).toMatchObject({
      unavailableReason: 'ACQUISITION_NOT_LINKED',
    })
    // The acquisition's channel has no declared spend: unknown, not free.
    expect(
      current.cac.rows.find((r) => r.dimension === 'channel' && r.key === 'yandex / cpc'),
    ).toMatchObject({ spend: null, acquired: 1, cac: null, unavailableReason: 'SPEND_NOT_MAPPED' })
  })

  it('has no rows without a spend source, and none acquired without a payment source', async () => {
    const none = await setup(['crm', 'commerce'])
    await syncAll(none)
    expect((await analysis(none.repo)).current.cac.rows).toEqual([])

    const s = await setup(['crm'])
    await syncAll(s)
    await addCabinet(s, 'ads', [{ date: '2026-09-05', campaign: '42', cost: '100.00' }], {
      utmCampaign: true,
      source: 'yandex',
    })
    const rows = (await analysis(s.repo)).current.cac.rows
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows)
      expect(r).toMatchObject({
        acquired: null,
        cac: null,
        unavailableReason: 'PAYMENTS_NOT_CONNECTED',
      })
  })
})
