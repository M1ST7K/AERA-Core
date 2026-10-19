import { describe, expect, it } from 'vitest'
import { rankInsights, type Insight } from './index'

function insight(input: Partial<Insight> & Pick<Insight, 'id' | 'severity' | 'trust'>): Insight {
  return {
    type: 'REVENUE_DROP',
    titleKey: 'insight.revenueDrop',
    params: {},
    magnitude: null,
    evidence: [],
    period: { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' },
    comparisonPeriod: { from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' },
    affected: [],
    nextView: 'revenue',
    calculationVersion: 1,
    ...input,
  }
}

describe('insight ranking layer', () => {
  it('orders by severity, then trust, then magnitude without creating insights', () => {
    const ranked = rankInsights([
      insight({ id: 'info', severity: 'info', trust: 'VERIFIED', magnitude: 0.9 }),
      insight({ id: 'warn-derived', severity: 'warning', trust: 'DERIVED', magnitude: 0.8 }),
      insight({
        id: 'warn-verified-small',
        severity: 'warning',
        trust: 'VERIFIED',
        magnitude: 0.1,
      }),
      insight({
        id: 'warn-verified-large',
        severity: 'warning',
        trust: 'VERIFIED',
        magnitude: 0.7,
      }),
      insight({ id: 'crit', severity: 'critical', trust: 'DEGRADED', magnitude: 0.2 }),
    ])

    expect(ranked.map((item) => item.id)).toEqual([
      'crit',
      'warn-verified-large',
      'warn-verified-small',
      'warn-derived',
      'info',
    ])
  })
})
