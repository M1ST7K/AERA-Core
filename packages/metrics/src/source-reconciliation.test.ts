import {
  NO_CAPABILITIES,
  type CanonicalRecord,
  type CanonicalType,
  type Connection,
  type ConnectionCategory,
  type ConnectorCapabilities,
  type OutcomeState,
} from '@aera/domain'
import { describe, expect, it } from 'vitest'
import {
  businessPeriod,
  latestMatureReconciliation,
  reconcileSources,
  type ReconciliationMeasure,
} from './source-reconciliation'

const ZONE = 'Europe/Moscow'
const NOW = new Date('2026-10-10T12:00:00.000Z')
const SYNCED = '2026-10-10T11:00:00.000Z'
// September 2026 in Moscow (UTC+3).
const SEPTEMBER = { from: '2026-08-31T21:00:00.000Z', to: '2026-09-30T21:00:00.000Z' }
const IN_SEPTEMBER = '2026-09-15T10:00:00.000Z'

function connection(
  id: string,
  category: ConnectionCategory,
  capabilities: Partial<ConnectorCapabilities>,
  health: Partial<Connection['health']> = {},
): Connection {
  return {
    id,
    workspaceId: 'ws',
    kind: category === 'advertising' ? 'auxiliary' : 'business',
    position: 1,
    providerKey: 'test',
    providerVersion: '1',
    displayName: id.toUpperCase(),
    accountDescriptor: '',
    category,
    capabilities: { ...NO_CAPABILITIES, ...capabilities },
    health: { status: 'healthy', errorCount: 0, lastIncrementalSyncAt: SYNCED, ...health },
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

let seq = 0
function record(
  connectionId: string,
  canonicalType: CanonicalType,
  extra: {
    at?: string
    state?: OutcomeState
    attributes?: CanonicalRecord['attributes']
  } = {},
): CanonicalRecord {
  seq += 1
  return {
    id: `r${seq}`,
    workspaceId: 'ws',
    connectionId,
    canonicalType,
    source: { providerEntityType: canonicalType, providerEntityId: String(seq) },
    ...(extra.state ? { state: extra.state } : {}),
    mappingVersion: 1,
    attributes: extra.attributes ?? {},
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: extra.at ?? IN_SEPTEMBER,
    updatedAt: extra.at ?? IN_SEPTEMBER,
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
  }
}

const times = <T>(n: number, make: () => T) => Array.from({ length: n }, make)

const crm = connection('crm', 'crm', { leads: true, opportunities: true, expectedValue: true })
const erp = connection('erp', 'erp', { orders: true, payments: true, expectedValue: true })
const ads = connection('ads', 'advertising', { marketingPerformance: true, adSpend: true })

function run(
  records: CanonicalRecord[],
  options: { connections?: Connection[]; now?: Date; threshold?: number } = {},
) {
  return reconcileSources({
    period: SEPTEMBER,
    reportingPeriod: 'calendar_month',
    timezone: ZONE,
    baseCurrency: 'RUB',
    connections: options.connections ?? [crm, erp, ads],
    records,
    thresholdPercent: options.threshold ?? 20,
    now: options.now ?? NOW,
  })
}

const comparison = (result: ReturnType<typeof run>, measure: ReconciliationMeasure) =>
  result.comparisons.find((c) => c.measure === measure)!

const deals = (crmCount: number, erpCount: number) => [
  ...times(crmCount, () => record('crm', 'opportunity', { state: 'completed' })),
  ...times(erpCount, () => record('erp', 'order', { state: 'completed' })),
]

describe('source reconciliation', () => {
  it('computes the business period in the workspace zone', () => {
    expect(businessPeriod('calendar_month', ZONE, NOW, 1)).toEqual(SEPTEMBER)
    expect(businessPeriod('calendar_month', ZONE, NOW, 0)).toEqual({
      from: '2026-09-30T21:00:00.000Z',
      to: '2026-10-31T21:00:00.000Z',
    })
    expect(businessPeriod('calendar_quarter', ZONE, NOW, 1)).toEqual({
      from: '2026-06-30T21:00:00.000Z',
      to: '2026-09-30T21:00:00.000Z',
    })
    expect(businessPeriod('calendar_month', 'America/New_York', NOW, 1)).toEqual({
      from: '2026-09-01T04:00:00.000Z',
      to: '2026-10-01T04:00:00.000Z',
    })
    expect(businessPeriod('rolling_30', ZONE, NOW, 1)).toEqual({
      from: '2026-09-09T21:00:00.000Z',
      to: '2026-10-09T21:00:00.000Z',
    })
    expect(businessPeriod('calendar_month', ZONE, new Date('2026-01-15T00:00:00.000Z'), 1)).toEqual(
      { from: '2025-11-30T21:00:00.000Z', to: '2025-12-31T21:00:00.000Z' },
    )
  })

  it('counts records by the local day: boundaries follow the workspace zone', () => {
    const result = run([
      // 1 September 01:00 Moscow: in September.
      record('crm', 'opportunity', { at: '2026-08-31T22:00:00.000Z' }),
      // 1 October 01:00 Moscow: not in September.
      record('crm', 'opportunity', { at: '2026-09-30T22:00:00.000Z' }),
    ])
    expect(result.rows.find((r) => r.measure === 'deals' && r.group === 'crm')?.value).toBe(1)
  })

  it('matches exactly, stays under the threshold, and flags a gap at exactly 20 %', () => {
    expect(comparison(run(deals(20, 20)), 'deals')).toMatchObject({
      percent: 0,
      difference: 0,
      status: 'ok',
    })
    expect(comparison(run(deals(20, 17)), 'deals')).toMatchObject({ percent: 15, status: 'ok' })
    expect(comparison(run(deals(20, 16)), 'deals')).toMatchObject({
      fromValue: 20,
      toValue: 16,
      difference: -4,
      percent: 20,
      status: 'mismatch',
    })
    // A per-workspace threshold moves the line.
    expect(comparison(run(deals(20, 16), { threshold: 25 }), 'deals').status).toBe('ok')
  })

  it('gives no percentage for a zero, small or unknown denominator', () => {
    expect(comparison(run(deals(0, 5)), 'deals')).toMatchObject({
      percent: null,
      status: 'small_denominator',
      difference: 5,
    })
    expect(comparison(run(deals(5, 2)), 'deals')).toMatchObject({
      percent: null,
      status: 'small_denominator',
    })
    // Ads report no conversions: the leads comparison is unknown, not zero.
    const leads = run([...times(30, () => record('crm', 'lead'))])
    expect(
      leads.rows.find((r) => r.measure === 'leads' && r.group === 'advertising'),
    ).toMatchObject({ value: null, availability: 'unavailable', reason: 'MEASURE_NOT_REPORTED' })
    expect(comparison(leads, 'leads')).toMatchObject({ percent: null, status: 'unavailable' })
  })

  it('compares money in base currency and degrades on a foreign currency', () => {
    const money = (amountMinor: number, currency = 'RUB') => ({ amountMinor, currency })
    const result = run([
      record('crm', 'opportunity', { attributes: { expectedValue: money(1_000_000) } }),
      record('erp', 'order', { attributes: { expectedValue: money(700_000) } }),
      record('erp', 'order', { attributes: { expectedValue: money(5_000, 'USD') } }),
      record('erp', 'payment', {
        attributes: { amount: money(600_000), confirmed: true, direction: 'incoming' },
      }),
      record('erp', 'payment', {
        attributes: { amount: money(900_000), confirmed: false, direction: 'incoming' },
      }),
    ])
    expect(comparison(result, 'expected_revenue')).toMatchObject({
      fromValue: 1_000_000,
      toValue: 700_000,
      percent: 30,
      status: 'mismatch',
    })
    expect(
      result.rows.find((r) => r.measure === 'expected_revenue' && r.group === 'accounting'),
    ).toMatchObject({ availability: 'degraded' })
    // CRM has no payments: verified revenue is compared only where both report it.
    expect(comparison(result, 'verified_revenue')).toMatchObject({
      fromValue: null,
      toValue: 600_000,
      status: 'unavailable',
    })
  })

  it('keeps the period immature during the grace window and picks the latest mature one', () => {
    const early = new Date('2026-10-03T12:00:00.000Z')
    const immature = run(deals(20, 10), { now: early })
    expect(immature.mature).toBe(false)
    expect(comparison(immature, 'deals')).toMatchObject({
      percent: 50,
      status: 'immature',
      matureAt: '2026-10-05T21:00:00.000Z',
    })
    const latest = latestMatureReconciliation({
      reportingPeriod: 'calendar_month',
      timezone: ZONE,
      baseCurrency: 'RUB',
      connections: [crm, erp, ads],
      records: deals(20, 10),
      thresholdPercent: 20,
      now: early,
    })
    expect(latest?.period).toEqual({
      from: '2026-07-31T21:00:00.000Z',
      to: '2026-08-31T21:00:00.000Z',
    })
  })

  it('does not alert on stale data: a source not synced since the grace window ended', () => {
    const late = connection(
      'erp',
      'erp',
      { orders: true },
      {
        lastIncrementalSyncAt: '2026-10-04T00:00:00.000Z',
      },
    )
    expect(comparison(run(deals(20, 10), { connections: [crm, late, ads] }), 'deals').status).toBe(
      'stale',
    )
    const broken = connection('erp', 'erp', { orders: true }, { status: 'action_required' })
    expect(
      comparison(run(deals(20, 10), { connections: [crm, broken, ads] }), 'deals').status,
    ).toBe('stale')
  })

  it('reports a missing accounting system and a disconnected ad cabinet as unknown', () => {
    const noErp = run(deals(20, 0), { connections: [crm, ads] })
    expect(noErp.rows.find((r) => r.measure === 'deals' && r.group === 'accounting')).toMatchObject(
      { value: null, reason: 'SOURCE_NOT_CONNECTED' },
    )
    expect(comparison(noErp, 'deals').status).toBe('unavailable')

    const gone = connection('ads', 'advertising', { adSpend: true }, { status: 'disconnected' })
    const result = run(
      [
        ...times(30, () => record('crm', 'lead')),
        record('ads', 'marketing_performance', { attributes: { conversions: 3 } }),
      ],
      { connections: [crm, erp, gone] },
    )
    expect(
      result.rows.find((r) => r.measure === 'leads' && r.group === 'advertising'),
    ).toMatchObject({ value: null, reason: 'SOURCE_NOT_CONNECTED' })
  })

  it('compares platform-reported conversions with CRM leads when the cabinet reports them', () => {
    const result = run([
      ...times(40, () => record('crm', 'lead')),
      record('ads', 'marketing_performance', { attributes: { conversions: 30 } }),
      record('ads', 'marketing_performance', { attributes: { conversions: 20 } }),
    ])
    expect(comparison(result, 'leads')).toMatchObject({
      fromValue: 50,
      toValue: 40,
      percent: 25,
      status: 'mismatch',
    })
  })

  it('late data within the grace window changes nothing until the period matures', () => {
    const before = run(deals(20, 20), { now: new Date('2026-10-02T00:00:00.000Z') })
    expect(comparison(before, 'deals').status).toBe('immature')
    const after = run([...deals(20, 20), ...deals(0, 8)])
    expect(comparison(after, 'deals')).toMatchObject({ toValue: 28, status: 'mismatch' })
  })
})
