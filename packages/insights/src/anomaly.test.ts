import type { MetricResult } from '@aera/domain'
import { METRIC_KEYS, type Analysis, type MetricKey } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { detectLatestPointAnomaly } from './anomaly'
import { evaluateInsights, INSIGHT_RULES, type InsightContext } from './index'

const points = (values: readonly number[]) =>
  values.map((value, index) => ({ at: `2026-09-${String(index + 1).padStart(2, '0')}`, value }))

const datedPoints = (values: readonly number[], start = '2026-08-01T00:00:00.000Z') =>
  values.map((value, index) => ({
    at: new Date(Date.parse(start) + index * 86_400_000).toISOString().slice(0, 10),
    value,
  }))

describe('robust point anomaly detection', () => {
  it('requires at least fourteen baseline points', () => {
    expect(detectLatestPointAnomaly(points([...Array(13).fill(100), 20]))).toBeNull()
  })

  it('detects a material deviation from a stable baseline', () => {
    expect(detectLatestPointAnomaly(points([...Array(14).fill(100), 40]))).toMatchObject({
      value: 40,
      baseline: 100,
      relativeDeviation: -0.6,
      robustScore: null,
      direction: 'low',
      sampleSize: 14,
    })
  })

  it('does not flag a point that is plausible for a noisy baseline', () => {
    const baseline = Array.from({ length: 14 }, (_, index) => (index % 2 === 0 ? 70 : 130))
    expect(detectLatestPointAnomaly(points([...baseline, 130]))).toBeNull()
  })

  it('uses same-cycle history to avoid a false positive caused by weekly seasonality', () => {
    const values = Array.from({ length: 36 }, (_, index) => (index % 7 === 0 ? 50 : 100))
    expect(detectLatestPointAnomaly(datedPoints(values))).toBeNull()
  })

  it('detects a deviation from the weekly seasonal baseline when enough cycles exist', () => {
    const values: number[] = Array.from({ length: 36 }, (_, index) => (index % 7 === 0 ? 50 : 100))
    values[35] = 10
    expect(detectLatestPointAnomaly(datedPoints(values))).toMatchObject({
      value: 10,
      baseline: 50,
      relativeDeviation: -0.8,
      direction: 'low',
      sampleSize: 5,
      detectorType: 'seasonal_weekday_median_mad',
    })
  })

  it('evaluates an explicit static threshold without requiring historical points', () => {
    expect(
      detectLatestPointAnomaly([{ at: '2026-09-27', value: 40 }], {
        staticLowerThreshold: 50,
      }),
    ).toMatchObject({
      baseline: 50,
      value: 40,
      relativeDeviation: -0.2,
      direction: 'low',
      confidence: 'high',
      sampleSize: 0,
      detectorType: 'static_threshold',
    })
  })

  it('uses an interpretable rolling mean and standard deviation on a noisy baseline', () => {
    const baseline = Array.from({ length: 14 }, (_, index) => (index % 2 === 0 ? 90 : 110))
    expect(detectLatestPointAnomaly(points([...baseline, 50]))).toMatchObject({
      baseline: 100,
      value: 50,
      relativeDeviation: -0.5,
      standardScore: 5,
      detectorType: 'rolling_mean_std',
      sampleSize: 14,
    })
  })
})

const AT = '2026-09-28T12:00:00.000Z'

const metric = (key: MetricKey): MetricResult => ({
  key,
  unit: key.includes('revenue')
    ? 'money'
    : key.includes('rate') || key.includes('coverage')
      ? 'ratio'
      : 'count',
  value: key === 'verified_paid_revenue' ? 1_000 : 0,
  trust: 'VERIFIED',
  availability: 'available',
  provenance: [],
  calculatedAt: AT,
  dataFreshnessSeconds: 60,
  calculationVersion: 1,
})

const analysis = (period: Analysis['period'], daily: Analysis['revenue']['daily']): Analysis => ({
  period,
  metrics: Object.fromEntries(METRIC_KEYS.map((key) => [key, metric(key)])) as Record<
    MetricKey,
    MetricResult
  >,
  funnel: [],
  sources: [],
  sourceDaily: [],
  revenue: { daily, byConnection: [], byProduct: [] },
  resolution: {
    outcomes: [],
    payments: [],
    refunds: [],
    currencyMismatches: [],
    conflicts: [],
  },
  unmappedOutcomeShare: 0,
  unmatchedPaymentCount: 0,
})

describe('revenue anomaly insight', () => {
  it('uses the latest complete UTC day and ignores the partial current day', () => {
    const comparisonDaily = Array.from({ length: 14 }, (_, index) => ({
      date: `2026-09-${String(index + 1).padStart(2, '0')}`,
      verifiedPaid: 100,
      refunded: 0,
    }))
    const currentDaily = [
      ...Array.from({ length: 12 }, (_, index) => ({
        date: `2026-09-${String(index + 15).padStart(2, '0')}`,
        verifiedPaid: 100,
        refunded: 0,
      })),
      { date: '2026-09-27', verifiedPaid: 40, refunded: 0 },
      { date: '2026-09-28', verifiedPaid: 10_000, refunded: 0 },
    ]
    const ctx: InsightContext = {
      current: analysis(
        { from: '2026-09-15T00:00:00.000Z', to: '2026-09-29T00:00:00.000Z' },
        currentDaily,
      ),
      comparison: analysis(
        { from: '2026-09-01T00:00:00.000Z', to: '2026-09-15T00:00:00.000Z' },
        comparisonDaily,
      ),
      connections: [],
      issues: [],
      now: new Date(AT),
    }
    const rule = INSIGHT_RULES.find(({ key }) => key === 'REVENUE_ANOMALY')!

    expect(evaluateInsights(ctx, [rule])).toEqual([
      expect.objectContaining({
        id: 'REVENUE_ANOMALY:2026-09-27',
        type: 'REVENUE_ANOMALY',
        titleKey: 'insight.revenueAnomalyLow',
        magnitude: -0.6,
        params: { percent: 60, date: '2026-09-27' },
        anomaly: {
          detectorType: 'median_mad',
          observedAt: '2026-09-27',
          dimensions: { scope: 'workspace', metric: 'verified_paid_revenue' },
        },
        evidence: [
          expect.objectContaining({
            current: 40,
            comparison: 100,
            note: expect.stringContaining('median_baseline:26'),
          }),
        ],
      }),
    ])
  })

  it('does not replace unknown revenue with zero', () => {
    const current = analysis(
      { from: '2026-09-15T00:00:00.000Z', to: '2026-09-29T00:00:00.000Z' },
      [],
    )
    current.metrics.verified_paid_revenue = {
      ...current.metrics.verified_paid_revenue,
      value: null,
      availability: 'unavailable',
      unavailableReason: 'SOURCE_NOT_CONNECTED',
    }
    const ctx: InsightContext = {
      current,
      comparison: analysis(
        { from: '2026-09-01T00:00:00.000Z', to: '2026-09-15T00:00:00.000Z' },
        [],
      ),
      connections: [],
      issues: [],
      now: new Date(AT),
    }
    const rule = INSIGHT_RULES.find(({ key }) => key === 'REVENUE_ANOMALY')!

    expect(evaluateInsights(ctx, [rule])).toEqual([])
  })
})
