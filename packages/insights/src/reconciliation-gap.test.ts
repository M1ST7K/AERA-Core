import type { Connection } from '@aera/domain'
import type { ReconciliationComparison, SourceReconciliation } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { reconciliationGapRule, type InsightContext } from './index'

const period = { from: '2026-08-31T21:00:00.000Z', to: '2026-09-30T21:00:00.000Z' }

const comparison = (
  status: ReconciliationComparison['status'],
  percent: number | null,
  measure: ReconciliationComparison['measure'] = 'deals',
): ReconciliationComparison => ({
  measure,
  unit: 'count',
  from: 'crm',
  to: 'accounting',
  fromValue: 20,
  toValue: 14,
  difference: -6,
  percent,
  thresholdPercent: 20,
  status,
  matureAt: '2026-10-05T21:00:00.000Z',
})

function reconciliation(comparisons: ReconciliationComparison[]): SourceReconciliation {
  const source = (connectionId: string) => ({
    connectionId,
    displayName: connectionId.toUpperCase(),
    latestSyncAt: '2026-10-10T09:00:00.000Z',
    freshnessSeconds: 10_800,
    degraded: false,
  })
  return {
    version: 1,
    period,
    reportingPeriod: 'calendar_month',
    timezone: 'Europe/Moscow',
    currency: 'RUB',
    thresholdPercent: 20,
    mature: true,
    rows: (['crm', 'accounting'] as const).flatMap((group) =>
      comparisons.map((c) => ({
        measure: c.measure,
        group,
        unit: c.unit,
        value: group === 'crm' ? c.fromValue : c.toValue,
        availability: 'available' as const,
        reason: null,
        authority: group === 'crm',
        sources: [source(group === 'crm' ? 'crm' : 'erp')],
        latestSyncAt: '2026-10-10T09:00:00.000Z',
        freshnessSeconds: 10_800,
        matureAt: c.matureAt,
      })),
    ),
    comparisons,
  }
}

const ctx = (value: SourceReconciliation | null) =>
  ({
    connections: [{ id: 'crm' }, { id: 'erp' }] as Connection[],
    now: new Date('2026-10-10T12:00:00.000Z'),
    reconciliation: value,
  }) as unknown as InsightContext

describe('reconciliation gap insight', () => {
  it('raises one critical insight per business period with sources, values and freshness', () => {
    const insight = reconciliationGapRule.evaluate(
      ctx(
        reconciliation([
          comparison('mismatch', 30),
          comparison('mismatch', 45, 'completed'),
          comparison('ok', 5, 'expected_revenue'),
        ]),
      ),
    )
    expect(insight).toMatchObject({
      id: `SOURCE_RECONCILIATION_GAP:${period.from}`,
      severity: 'critical',
      trust: 'DERIVED',
      period,
      params: {
        measure: 'completed',
        percent: 45,
        threshold: 20,
        periodFrom: '2026-09-01',
        periodTo: '2026-09-30',
        sources: 'CRM, ERP',
        freshnessHours: 3,
        incomplete: 0,
        gaps: 2,
      },
      affected: [
        { kind: 'connection', id: 'crm' },
        { kind: 'connection', id: 'erp' },
      ],
    })
    expect(insight?.evidence).toHaveLength(2)
  })

  it('stays silent for immature, stale, small, unknown or in-threshold comparisons', () => {
    expect(reconciliationGapRule.evaluate(ctx(null))).toBeNull()
    for (const status of ['immature', 'stale', 'small_denominator', 'unavailable', 'ok'] as const)
      expect(
        reconciliationGapRule.evaluate(ctx(reconciliation([comparison(status, 50)]))),
        status,
      ).toBeNull()
  })

  it('keeps the same id when late data changes the numbers of the same period', () => {
    const first = reconciliationGapRule.evaluate(ctx(reconciliation([comparison('mismatch', 30)])))
    const later = reconciliationGapRule.evaluate(
      ctx(reconciliation([comparison('mismatch', 40, 'completed')])),
    )
    expect(later?.id).toBe(first?.id)
  })
})
