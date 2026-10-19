import type { DataQualityReport } from '@aera/data-quality'
import type { MetricResult } from '@aera/domain'
import type { Analysis } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { calculateRevenueTruth } from './revenue-truth'

function metric(
  key: string,
  value: number | null,
  overrides: Partial<MetricResult> = {},
): MetricResult {
  return {
    key,
    unit: key.includes('coverage') ? 'ratio' : 'money',
    value,
    trust: value === null ? 'UNAVAILABLE' : 'VERIFIED',
    availability: value === null ? 'unavailable' : 'available',
    provenance: [],
    calculatedAt: '2026-10-19T20:00:00.000Z',
    dataFreshnessSeconds: value === null ? null : 60,
    calculationVersion: 1,
    ...overrides,
  }
}

function analysis(input: {
  revenue: MetricResult
  coverage?: MetricResult
}): Analysis {
  return {
    metrics: {
      verified_paid_revenue: input.revenue,
      revenue_attribution_coverage:
        input.coverage ?? metric('revenue_attribution_coverage', 0.9, { unit: 'ratio' }),
    },
  } as unknown as Analysis
}

function dataQuality(high = 0, critical = 0): DataQualityReport {
  return {
    issues: [],
    bySeverity: { critical, high, medium: 0, low: 0, info: 0 },
    bySection: {},
  }
}

describe('Revenue Truth', () => {
  it('returns null score when verified revenue itself is unavailable', () => {
    const result = calculateRevenueTruth({
      analysis: analysis({
        revenue: metric('verified_paid_revenue', null, {
          unavailableReason: 'SOURCE_NOT_CONNECTED',
        }),
      }),
      dataQuality: dataQuality(),
    })

    expect(result.score).toBeNull()
    expect(result.factors).toHaveLength(4)
    expect(result.factors[0]).toMatchObject({
      key: 'verified_revenue',
      status: 'UNAVAILABLE',
      explanation: 'SOURCE_NOT_CONNECTED',
    })
  })

  it('scores fully trusted, fresh, clean and well-attributed revenue at 100', () => {
    const result = calculateRevenueTruth({
      analysis: analysis({ revenue: metric('verified_paid_revenue', 1_000_000) }),
      dataQuality: dataQuality(),
    })

    expect(result.score).toBe(100)
    expect(result.factors.every((item) => item.status === 'OK')).toBe(true)
  })

  it('degrades deterministically when revenue, DQ and attribution carry warnings', () => {
    const result = calculateRevenueTruth({
      analysis: analysis({
        revenue: metric('verified_paid_revenue', 1_000_000, {
          trust: 'DEGRADED',
          availability: 'degraded',
        }),
        coverage: metric('revenue_attribution_coverage', 0.45, { unit: 'ratio' }),
      }),
      dataQuality: dataQuality(1),
    })

    expect(result.score).toBe(64)
    expect(result.factors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'verified_revenue', status: 'WARNING' }),
        expect.objectContaining({ key: 'data_quality', status: 'WARNING' }),
        expect.objectContaining({ key: 'attribution_coverage', status: 'WARNING' }),
      ]),
    )
  })

  it('does not coerce an unavailable optional factor to zero', () => {
    const result = calculateRevenueTruth({
      analysis: analysis({
        revenue: metric('verified_paid_revenue', 1_000_000),
        coverage: metric('revenue_attribution_coverage', null, { unit: 'ratio' }),
      }),
      dataQuality: dataQuality(),
    })

    expect(result.score).toBe(100)
    expect(result.factors.find((item) => item.key === 'attribution_coverage')?.status).toBe(
      'UNAVAILABLE',
    )
  })

  it('marks stale verified revenue without changing the revenue amount', () => {
    const result = calculateRevenueTruth({
      analysis: analysis({
        revenue: metric('verified_paid_revenue', 1_000_000, { dataFreshnessSeconds: 7_200 }),
      }),
      dataQuality: dataQuality(),
    })

    expect(result.score).toBe(91)
    expect(result.factors.find((item) => item.key === 'freshness')).toMatchObject({
      status: 'WARNING',
      explanation: 'VERIFIED_REVENUE_STALE',
    })
  })
})
