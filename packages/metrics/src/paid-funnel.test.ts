import { describe, expect, it } from 'vitest'
import type { MetricResult } from '@aera/domain'
import { buildFunnel, type MetricKey } from './analyze'
import { averageVerifiedPaidCompleted, paidCompletedStageValue } from './paid-funnel'

describe('verified paid funnel count', () => {
  it('does not claim zero paid deals when verified revenue is nonzero but unlinked', () => {
    expect(
      paidCompletedStageValue({
        linkedCompletedPaid: 0,
        verifiedPaidRevenue: 916_961_00,
        unmatchedVerifiedPayments: 7,
      }),
    ).toBeNull()
  })
  it('shows unknown rather than a deceptively precise count when even one payment is unmatched', () => {
    expect(
      paidCompletedStageValue({
        linkedCompletedPaid: 3,
        verifiedPaidRevenue: 200_000,
        unmatchedVerifiedPayments: 1,
      }),
    ).toBeNull()
  })
  it('keeps zero when no verified money was received', () => {
    expect(
      paidCompletedStageValue({
        linkedCompletedPaid: 0,
        verifiedPaidRevenue: 0,
        unmatchedVerifiedPayments: 0,
      }),
    ).toBe(0)
  })
  it('keeps positively linked completed deals when reconciliation is complete', () => {
    expect(
      paidCompletedStageValue({
        linkedCompletedPaid: 12,
        verifiedPaidRevenue: 240_000,
        unmatchedVerifiedPayments: 0,
      }),
    ).toBe(12)
  })
})


const periodStart = Date.parse('2026-11-01T00:00:00.000Z')
const periodEnd = Date.parse('2026-11-08T00:00:00.000Z')
const inPeriod = (iso: string) => {
  const at = Date.parse(iso)
  return Number.isFinite(at) && at >= periodStart && at < periodEnd
}
const pay = (amountBase: number | null, occurredAt = '2026-11-03T10:00:00.000Z') => ({
  amountBase, record: { occurredAt },
})

describe('linked completed average uses deal denominators, not all receipts', () => {
  it('averages per paid completed deal and counts multiple instalments as one deal', () => {
    expect(averageVerifiedPaidCompleted([
      { payments: [pay(1_000), pay(2_000)] },
      { payments: [pay(7_000)] },
      { payments: [] }, // completed but not paid; must not dilute the paid average
    ], inPeriod)).toBe(5_000)
  })

  it('never counts payments outside the selected half-open period', () => {
    expect(averageVerifiedPaidCompleted([
      { payments: [pay(3_000, '2026-10-31T23:59:59.999Z'), pay(5_000, '2026-11-01T00:00:00.000Z')] },
      { payments: [pay(7_000, '2026-11-08T00:00:00.000Z')] },
    ], inPeriod)).toBe(5_000)
    expect(averageVerifiedPaidCompleted([
      { payments: [pay(7_000, '2026-11-08T00:00:00.000Z')] },
    ], inPeriod)).toBeNull()
  })

  it('does not invent a smaller average when linked paid amount is unknown or unsafe', () => {
    expect(averageVerifiedPaidCompleted([{ payments: [pay(1_000), pay(null)] }], inPeriod)).toBeNull()
    expect(averageVerifiedPaidCompleted([{ payments: [pay(Number.MAX_SAFE_INTEGER), pay(1)] }], inPeriod)).toBeNull()
    expect(averageVerifiedPaidCompleted([{ payments: [pay(Number.NaN)] }], inPeriod)).toBeNull()
    expect(averageVerifiedPaidCompleted([{ payments: [pay(-100)] }], inPeriod)).toBeNull()
    expect(averageVerifiedPaidCompleted([{ payments: [] }], inPeriod)).toBeNull()
    expect(averageVerifiedPaidCompleted([{ payments: [pay(0)] }], inPeriod)).toBe(0)
  })
})

/** Independent period aggregates are not a joined unique-entity cohort. */
const stageMetric = (value: number | null, availability: 'available' | 'unavailable' = 'available') =>
  ({ value, availability, trust: 'OBSERVED' } as MetricResult)

const stageMetrics = (sessions: number | null, intents: number, committed: number, completed: number) => ({
  sessions: stageMetric(sessions, sessions === null ? 'unavailable' : 'available'),
  new_intents: stageMetric(intents),
  committed_outcomes: stageMetric(committed),
  completed_outcomes: stageMetric(completed),
  verified_paid_revenue: stageMetric(null, 'unavailable'),
} as unknown as Record<MetricKey, MetricResult>)

describe('aggregate dashboard stages require verified cohort before conversion', () => {
  it('does not invent 130.3% from 33 visits and 43 CRM enquiries', () => {
    const stages = buildFunnel(stageMetrics(33, 43, 43, 41), [], [], 0)
    expect(stages.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: 'sessions', value: 33 },
      { key: 'intents', value: 43 },
      { key: 'committed', value: 43 },
      { key: 'completed', value: 41 },
    ])
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null, null])
  })

  it('does not infer a 70% conversion from descending unrelated aggregates', () => {
    const stages = buildFunnel(stageMetrics(100, 70, 60, 58), [], [], 0)
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null, null])
  })

  it('keeps CRM-only counts but cannot prove transitions without joined IDs', () => {
    const stages = buildFunnel(stageMetrics(null, 20, 19, 18), [], [], 0)
    expect(stages.map((stage) => stage.key)).toEqual(['intents', 'committed', 'completed'])
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null])
  })
})
