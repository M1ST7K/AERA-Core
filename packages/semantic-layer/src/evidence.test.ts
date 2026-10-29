import type { DataQualityReport } from '@aera/data-quality'
import type { DataQualityIssue, MetricResult } from '@aera/domain'
import type { Insight } from '@aera/insights'
import type { Analysis } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { projectInsightEvidence } from './evidence'

const PERIOD = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-08T00:00:00.000Z' }
const COMPARISON = { from: '2026-09-24T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }

function metric(overrides: Partial<MetricResult> = {}): MetricResult {
  return {
    key: 'verified_paid_revenue',
    unit: 'money',
    value: 800_000,
    trust: 'VERIFIED',
    availability: 'available',
    provenance: [
      {
        connectionId: 'conn_payments',
        capability: 'verifiedRevenue',
        sourceEntity: 'payment',
        role: 'authoritative',
      },
    ],
    calculatedAt: '2026-10-08T00:00:00.000Z',
    dataFreshnessSeconds: 120,
    calculationVersion: 3,
    coverage: 0.95,
    ...overrides,
  }
}

function withoutCoverage(value: MetricResult): MetricResult {
  const result = { ...value }
  delete result.coverage
  return result
}

function analysis(metrics: Record<string, MetricResult>): Analysis {
  return { metrics } as unknown as Analysis
}

function insight(overrides: Partial<Insight> = {}): Insight {
  return {
    id: 'REVENUE_DROP:2026-10-01',
    type: 'REVENUE_DROP',
    severity: 'warning',
    trust: 'VERIFIED',
    titleKey: 'insight.revenueDrop',
    params: { percent: 20 },
    magnitude: -0.2,
    evidence: [
      {
        metricKey: 'verified_paid_revenue',
        current: 800_000,
        comparison: 1_000_000,
        unit: 'money',
      },
    ],
    period: PERIOD,
    comparisonPeriod: COMPARISON,
    affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
    nextView: 'revenue',
    calculationVersion: 7,
    ...overrides,
  }
}

function issue(): DataQualityIssue {
  return {
    id: 'dq_stale_payments',
    workspaceId: 'ws_1',
    section: 'freshness',
    code: 'DATA_STALE',
    severity: 'high',
    connectionId: 'conn_payments',
    affectedMetrics: ['verified_paid_revenue'],
    messageKey: 'dq.stale',
    messageParams: {},
    recommendedActionKey: 'dq.action.syncNow',
    firstSeenAt: '2026-10-08T00:00:00.000Z',
    lastSeenAt: '2026-10-08T00:00:00.000Z',
    occurrences: 1,
  }
}

function dq(issues: DataQualityIssue[] = []): DataQualityReport {
  return {
    issues,
    bySeverity: { critical: 0, high: issues.length, medium: 0, low: 0, info: 0 },
    bySection: issues.length ? { freshness: issues.length } : {},
  }
}

describe('Revenue Control Evidence projection', () => {
  it('projects the same metric fact with provenance, delta, trust and DQ references', () => {
    const result = projectInsightEvidence({
      insight: insight(),
      analysis: analysis({ verified_paid_revenue: metric() }),
      dataQuality: dq([issue()]),
    })

    expect(result).toEqual([
      {
        metric: 'verified_paid_revenue',
        unit: 'money',
        current: 800_000,
        comparison: 1_000_000,
        delta: -200_000,
        period: PERIOD,
        comparisonPeriod: COMPARISON,
        source: ['conn_payments'],
        trust: 'VERIFIED',
        freshnessSeconds: 120,
        coverage: 0.95,
        calculationVersion: 3,
        dataQualityIssues: ['dq_stale_payments'],
        limitations: [],
      },
    ])
  })

  it('preserves explicit insight limitations and unavailable metric reasons', () => {
    const unavailable = withoutCoverage(
      metric({
        value: null,
        trust: 'UNAVAILABLE',
        availability: 'unavailable',
        provenance: [],
        dataFreshnessSeconds: null,
        unavailableReason: 'AWAITING_FIRST_SYNC',
      }),
    )
    const result = projectInsightEvidence({
      insight: insight({
        evidence: [
          {
            metricKey: 'verified_paid_revenue',
            current: null,
            comparison: 1_000_000,
            unit: 'money',
            note: 'comparison_only',
          },
        ],
      }),
      analysis: analysis({ verified_paid_revenue: unavailable }),
      dataQuality: dq(),
    })[0]

    expect(result?.delta).toBeNull()
    expect(result?.source).toEqual([])
    expect(result?.limitations).toEqual(
      expect.arrayContaining([
        'comparison_only',
        'AWAITING_FIRST_SYNC',
        'SOURCE_PROVENANCE_UNAVAILABLE',
      ]),
    )
  })

  it('uses the evidence value itself as coverage for coverage metrics', () => {
    const coverageMetric = withoutCoverage(
      metric({ key: 'revenue_attribution_coverage', unit: 'ratio', value: 0.62 }),
    )
    const result = projectInsightEvidence({
      insight: insight({
        evidence: [
          {
            metricKey: 'revenue_attribution_coverage',
            current: 0.62,
            comparison: 0.8,
            unit: 'ratio',
          },
        ],
      }),
      analysis: analysis({ revenue_attribution_coverage: coverageMetric }),
      dataQuality: dq(),
    })[0]

    expect(result?.coverage).toBe(0.62)
    expect(result?.delta).toBeCloseTo(-0.18)
  })

  it('keeps the rule unit for evidence keys outside the metric registry', () => {
    // Cross-source reconciliation reports `reconciliation.<measure>`; without its unit the cabinet shows «—».
    const result = projectInsightEvidence({
      insight: insight({
        evidence: [
          {
            metricKey: 'reconciliation.expected_revenue',
            current: 78_820_000,
            comparison: 251_200_000,
            unit: 'money',
          },
        ],
      }),
      analysis: analysis({}),
      dataQuality: dq(),
    })[0]

    expect(result?.metric).toBe('reconciliation.expected_revenue')
    expect(result?.unit).toBe('money')
  })
})
