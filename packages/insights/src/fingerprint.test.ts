import { describe, expect, it } from 'vitest'
import {
  evaluateInsights,
  insightFingerprint,
  INSIGHT_RULES,
  type Insight,
  type InsightContext,
} from './index'

function insight(
  input: Partial<Insight> & Pick<Insight, 'type' | 'calculationVersion' | 'affected'>,
): Pick<Insight, 'type' | 'calculationVersion' | 'affected' | 'id'> {
  return {
    id: `${input.type}:2026-10-01T00:00:00.000Z`,
    ...input,
  }
}

describe('insightFingerprint', () => {
  it('is stable across rolling periods and never includes insight.id', () => {
    const affected = [{ kind: 'metric' as const, id: 'verified_paid_revenue' }]
    expect(
      insightFingerprint(
        insight({
          type: 'REVENUE_DROP',
          calculationVersion: 1,
          affected,
          id: 'REVENUE_DROP:2026-09-01T00:00:00.000Z',
        }),
      ),
    ).toBe(
      insightFingerprint(
        insight({
          type: 'REVENUE_DROP',
          calculationVersion: 1,
          affected,
          id: 'REVENUE_DROP:2026-10-01T00:00:00.000Z',
        }),
      ),
    )
    expect(
      insightFingerprint(insight({ type: 'REVENUE_DROP', calculationVersion: 1, affected })),
    ).toBe('REVENUE_DROP:1:metric:verified_paid_revenue')
  })

  it('does not fall back to a period-scoped id when affected is empty', () => {
    expect(
      insightFingerprint(
        insight({
          type: 'CROSS_SOURCE_CONFLICT_SPIKE',
          calculationVersion: 1,
          affected: [],
          id: 'CROSS_SOURCE_CONFLICT_SPIKE:2026-10-01T00:00:00.000Z',
        }),
      ),
    ).toBe('CROSS_SOURCE_CONFLICT_SPIKE:1')
  })

  it('keeps DEAL_RISK_STALE and PIPELINE_DROP on metric identity rather than deal ids', () => {
    expect(
      insightFingerprint(
        insight({
          type: 'DEAL_RISK_STALE',
          calculationVersion: 1,
          affected: [{ kind: 'metric', id: 'weighted_pipeline_revenue' }],
        }),
      ),
    ).toBe('DEAL_RISK_STALE:1:metric:weighted_pipeline_revenue')
    expect(INSIGHT_RULES.some((rule) => rule.key === 'PIPELINE_DROP')).toBe(true)
  })
})

describe('PIPELINE_DROP baseline', () => {
  it('fires from the existing comparison engine when weighted pipeline drops', () => {
    const metric = (key: string, value: number) =>
      ({
        key,
        unit: 'money' as const,
        value,
        currency: 'RUB',
        trust: 'ESTIMATED' as const,
        availability: 'available' as const,
        provenance: [],
        calculatedAt: '2026-10-20T00:00:00.000Z',
        dataFreshnessSeconds: 60,
        calculationVersion: 1,
      }) as const
    const period = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-31T00:00:00.000Z' }
    const comparisonPeriod = { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }
    const current = {
      period,
      metrics: { weighted_pipeline_revenue: metric('weighted_pipeline_revenue', 80_00) },
    }
    const comparison = {
      period: comparisonPeriod,
      metrics: { weighted_pipeline_revenue: metric('weighted_pipeline_revenue', 100_00) },
    }
    const ctx = {
      current,
      comparison,
      connections: [],
      issues: [],
      now: new Date('2026-10-20T00:00:00.000Z'),
    } as unknown as InsightContext

    const rule = INSIGHT_RULES.find((item) => item.key === 'PIPELINE_DROP')
    const found = evaluateInsights(ctx, rule ? [rule] : []).find(
      (item) => item.type === 'PIPELINE_DROP',
    )
    expect(found).toMatchObject({
      type: 'PIPELINE_DROP',
      nextView: 'funnel',
    })
    expect(insightFingerprint(found!)).toBe('PIPELINE_DROP:1:metric:weighted_pipeline_revenue')
  })
})
