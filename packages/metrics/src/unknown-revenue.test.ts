import { describe, expect, it } from 'vitest'
import {
  MVP_ENTITLEMENTS,
  NO_CAPABILITIES,
  policyFromSuggestions,
  suggestAuthority,
  type CanonicalRecord,
  type Connection,
  type Workspace,
} from '@aera/domain'
import { attribute } from '@aera/attribution'
import { buildIdentityGraph } from '@aera/identity'
import { analyze } from './analyze'

const NOW = new Date('2026-11-09T12:00:00.000Z')
const PERIOD = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-10T00:00:00.000Z' }
const workspace: Workspace = {
  id: 'ws_null_revenue',
  name: 'Unknown revenue',
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
  expectedBusinessSources: 1,
}
const connection: Connection = {
  id: 'crm',
  workspaceId: workspace.id,
  kind: 'business',
  position: 1,
  providerKey: 'test',
  providerVersion: '1',
  displayName: 'CRM',
  accountDescriptor: '',
  category: 'crm',
  capabilities: {
    ...NO_CAPABILITIES,
    opportunities: true,
    expectedValue: true,
    payments: true,
    verifiedRevenue: true,
  },
  health: {
    status: 'healthy',
    errorCount: 0,
    lastIncrementalSyncAt: '2026-11-09T11:50:00.000Z',
  },
  createdAt: '2026-10-01T00:00:00.000Z',
}

const record = (
  id: string,
  canonicalType: CanonicalRecord['canonicalType'],
  attributes: CanonicalRecord['attributes'],
  state?: CanonicalRecord['state'],
): CanonicalRecord => ({
  id,
  workspaceId: workspace.id,
  connectionId: connection.id,
  canonicalType,
  source: { providerEntityType: canonicalType, providerEntityId: id },
  ...(state ? { state } : {}),
  mappingVersion: 1,
  attributes,
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  occurredAt: '2026-11-08T10:00:00.000Z',
  updatedAt: '2026-11-08T10:00:00.000Z',
  deleted: false,
  provenance: { provider: 'test', connectorVersion: '1' },
})

function run(records: CanonicalRecord[]) {
  const graph = buildIdentityGraph(records, [], NOW.toISOString())
  return analyze({
    workspace,
    connections: [connection],
    policy: policyFromSuggestions(workspace.id, suggestAuthority([connection])),
    records,
    graph,
    attribution: attribute(graph),
    degradedMetricKeys: new Set(),
    now: NOW,
  }, PERIOD)
}

const payment = (id: string, amount?: number) =>
  record(id, 'payment', {
    confirmed: true,
    direction: 'incoming',
    ...(amount === undefined ? {} : { amount: { amountMinor: amount, currency: 'RUB' } }),
  })
const openDeal = (id: string, amount?: number) =>
  record(id, 'opportunity', {
    ...(amount === undefined ? {} : { expectedValue: { amountMinor: amount, currency: 'RUB' } }),
  }, 'committed')

describe('unknown monetary amounts are not zero', () => {
  it('does not claim expected/committed revenue when a relevant deal has no amount', () => {
    const result = run([openDeal('known', 1250), openDeal('missing')])
    for (const key of ['expected_revenue', 'committed_revenue'] as const) {
      expect(result.metrics[key]).toMatchObject({
        value: null,
        trust: 'UNAVAILABLE',
        availability: 'unavailable',
        unavailableReason: 'INSUFFICIENT_DATA',
      })
    }
    expect(run([openDeal('genuine-zero', 0)]).metrics.expected_revenue.value).toBe(0)
    expect(run([openDeal('known', 1250)]).metrics.committed_revenue.value).toBe(1250)
  })

  it('does not publish nonfinite or overflowing minor-unit totals', () => {
    const invalidDeal = run([openDeal('normal', 10), openDeal('nan', Number.NaN)])
    expect(invalidDeal.metrics.expected_revenue.value).toBeNull()
    expect(invalidDeal.metrics.committed_revenue.value).toBeNull()

    const unsafePayment = run([payment('normal', 10), payment('infinite', Number.POSITIVE_INFINITY)])
    expect(unsafePayment.metrics.verified_paid_revenue.value).toBeNull()
    expect(unsafePayment.revenue.byConnection[0]?.verifiedPaid).toBeNull()

    const overflow = run([payment('max', Number.MAX_SAFE_INTEGER), payment('one', 1)])
    expect(overflow.metrics.verified_paid_revenue.value).toBeNull()
    expect(overflow.revenue.byProduct[0]?.verifiedPaid).toBeNull()
  })

  it('propagates unknown paid amounts through KPIs and breakdowns but keeps genuine zero', () => {
    const result = run([payment('known', 100), payment('missing')])
    for (const key of ['verified_paid_revenue', 'net_verified_revenue', 'projected_month_revenue'] as const)
      expect(result.metrics[key].value, key).toBeNull()

    expect(result.metrics.romi.value).toBeNull()
    expect(result.revenue.daily[0]?.verifiedPaid).toBeNull()
    expect(result.revenue.byConnection[0]?.verifiedPaid).toBeNull()
    expect(result.revenue.byProduct[0]?.verifiedPaid).toBeNull()
    expect(result.sources.find((r) => r.channel === 'unattributed')?.verifiedRevenue).toBeNull()

    const zero = run([payment('genuine-zero', 0)])
    expect(zero.metrics.verified_paid_revenue.value).toBe(0)
    expect(zero.revenue.daily[0]?.verifiedPaid).toBe(0)
    expect(zero.revenue.byConnection[0]?.verifiedPaid).toBe(0)
    expect(zero.revenue.byProduct[0]?.verifiedPaid).toBe(0)
  })
})


describe('average confirmed incoming payment is independent of deal linking', () => {
  it('shows a verified per-payment average even when completed deals cannot be reconciled', () => {
    const closed = record('unlinked-closed', 'opportunity', {}, 'completed')
    const result = run([payment('incoming-1', 1_000), payment('incoming-2', 3_000), closed])
    expect(result.metrics.avg_verified_incoming_payment).toMatchObject({
      value: 2_000,
      availability: 'available',
      trust: 'DERIVED',
      currency: 'RUB',
    })
    // A separate financial meaning; never backfill a per-completed-deal average.
    expect(result.metrics.avg_verified_revenue_per_completed.value).toBeNull()
    expect(result.metrics.completed_outcomes.value).toBe(1)
  })

  it('refuses an average when one incoming amount is missing or in unconverted currency', () => {
    const missing = run([payment('known', 5_000), payment('unknown')])
    expect(missing.metrics.avg_verified_incoming_payment.value).toBeNull()
    expect(missing.metrics.avg_verified_incoming_payment.unavailableReason).toBe('INSUFFICIENT_DATA')

    const fx = { ...payment('fx', 4_000), attributes: {
      confirmed: true, direction: 'incoming' as const,
      amount: { amountMinor: 4_000, currency: 'USD' },
    } }
    expect(run([payment('rub', 5_000), fx]).metrics.avg_verified_incoming_payment.value).toBeNull()
  })
})

describe('conversion must have a joined cohort, not just period totals', () => {
  it('does not invent lead-to-deal conversion from unrelated aggregate counts', () => {
    const result = run([openDeal('first', 1000), openDeal('second', 2000)])
    expect(result.metrics.committed_outcomes.value).toBe(2)
    // Channel totals are descriptive; same channel name is not record-level lineage.
    for (const row of result.sources) {
      expect(row.leadToCompletedRate).toBeNull()
      expect(row.revenuePerCompleted).toBeNull()
    }
    for (const key of ['lead_to_committed_rate', 'lead_to_completed_rate'] as const) {
      expect(result.metrics[key].value, key).toBeNull()
      expect(result.metrics[key].trust, key).toBe('UNAVAILABLE')
      expect(result.metrics[key].availability, key).toBe('unavailable')
      expect(result.metrics[key].unavailableReason, key).toBe('INSUFFICIENT_DATA')
    }
  })
})


describe('company-calendar daily revenue does not relabel aggregate UTC amounts', () => {
  it('preserves legacy UTC buckets and splits individual payments across local midnight', () => {
    const observed = (id: string, amount: number, occurredAt: string) => ({
      ...payment(id, amount),
      occurredAt,
      updatedAt: occurredAt,
    })
    // Both payments are on Nov 8 UTC, but one belongs to Nov 9 in Moscow.
    const result = run([
      observed('before-local-midnight', 1000, '2026-11-08T20:30:00.000Z'),
      observed('after-local-midnight', 2000, '2026-11-08T21:30:00.000Z'),
    ])
    expect(result.revenue.dailyTimeZone).toBe('Europe/Moscow')
    expect(result.revenue.daily).toEqual([
      { date: '2026-11-08', verifiedPaid: 3000, refunded: 0 },
    ])
    expect(result.revenue.dailyLocal).toEqual([
      { date: '2026-11-08', verifiedPaid: 1000, refunded: 0 },
      { date: '2026-11-09', verifiedPaid: 2000, refunded: 0 },
    ])
    expect(result.revenue.dailyLocal?.reduce((total, day) => total + (day.verifiedPaid ?? 0), 0)).toBe(3000)
  })
})
