import type { MetricResult } from '@aera/domain'
import { METRIC_KEYS, type Analysis, type MetricKey } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { AnalyticsQueryError, queryAnalytics } from './query'

const metric = (key: MetricKey, value: number): MetricResult => ({
  key,
  unit:
    key.includes('revenue') || key === 'avg_verified_revenue_per_completed'
      ? 'money'
      : key.includes('rate') || key.includes('coverage')
        ? 'ratio'
        : 'count',
  value,
  trust: 'VERIFIED',
  availability: 'available',
  provenance: [],
  calculatedAt: '2026-09-28T00:00:00.000Z',
  dataFreshnessSeconds: 60,
  calculationVersion: 1,
})

function analysis(multiplier: number): Analysis {
  const metrics = Object.fromEntries(
    METRIC_KEYS.map((key) => [key, metric(key, multiplier)]),
  ) as Record<MetricKey, MetricResult>
  return {
    period: {
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-10-01T00:00:00.000Z',
    },
    metrics,
    funnel: [],
    sources: [
      {
        channel: 'google_ads',
        sessions: 100 * multiplier,
        intents: 20 * multiplier,
        committed: 10 * multiplier,
        completed: 8 * multiplier,
        verifiedRevenue: 40_000 * multiplier,
        attributed: true,
        leadToCompletedRate: 0.4,
        revenuePerCompleted: 5_000,
      },
      {
        channel: 'unattributed',
        sessions: null,
        intents: 2,
        committed: 1,
        completed: 1,
        verifiedRevenue: 3_000,
        attributed: false,
        leadToCompletedRate: 0.5,
        revenuePerCompleted: 3_000,
      },
    ],
    sourceDaily: [],
    revenue: {
      daily: [
        { date: '2026-09-10', verifiedPaid: 1_000 * multiplier, refunded: 100 * multiplier },
        { date: '2026-09-11', verifiedPaid: 2_000 * multiplier, refunded: 0 },
      ],
      byConnection: [],
      byProduct: [],
    },
    resolution: {
      outcomes: [],
      payments: [],
      refunds: [],
      currencyMismatches: [],
      conflicts: [],
    },
    unmappedOutcomeShare: 0,
    unmatchedPaymentCount: 0,
  }
}

describe('analytics query', () => {
  it('returns acquisition-channel rows from the same semantic analysis', () => {
    const result = queryAnalytics(
      { current: analysis(2), comparison: analysis(1) },
      { metricKey: 'verified_paid_revenue', dimensions: ['acquisition_channel'] },
    )
    expect(result.definition.crossSource).toBe(true)
    expect(result.rows[0]).toMatchObject({
      dimensions: { acquisition_channel: 'google_ads' },
      value: 80_000,
      comparisonValue: 40_000,
      change: 1,
    })
    expect(result.warnings).toContain('UNATTRIBUTED_DATA_PRESENT')
  })

  it('rejects dimensions that the metric registry does not allow', () => {
    expect(() =>
      queryAnalytics(
        { current: analysis(1), comparison: analysis(1) },
        { metricKey: 'customers', dimensions: ['acquisition_channel'] },
      ),
    ).toThrowError(AnalyticsQueryError)
  })

  it('rejects unknown metric keys instead of guessing', () => {
    expect(() =>
      queryAnalytics(
        { current: analysis(1), comparison: analysis(1) },
        { metricKey: 'provider_magic_revenue', dimensions: [] },
      ),
    ).toThrowError(AnalyticsQueryError)
  })

  it('returns an explicit daily series only for registry-approved day-grain metrics', () => {
    const result = queryAnalytics(
      { current: analysis(2), comparison: analysis(1) },
      { metricKey: 'net_verified_revenue', dimensions: [], timeGrain: 'day' },
    )
    expect(result.series).toEqual([
      { at: '2026-09-10', value: 1_800 },
      { at: '2026-09-11', value: 4_000 },
    ])
    expect(result.rows).toEqual([])
  })

  it('rejects a day-grain query when the metric registry does not support it', () => {
    expect(() =>
      queryAnalytics(
        { current: analysis(1), comparison: analysis(1) },
        { metricKey: 'customers', dimensions: [], timeGrain: 'day' },
      ),
    ).toThrowError(AnalyticsQueryError)
  })
})
