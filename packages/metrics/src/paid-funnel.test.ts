import { describe, expect, it } from 'vitest'
import type { MetricResult } from '@aera/domain'
import { buildFunnel, type MetricKey } from './analyze'
import { averageVerifiedIncomingPayment, averageVerifiedPaidCompleted, paidCompletedStageValue } from './paid-funnel'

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
  it('does not misstate unknown verified money as zero paid deals', () => {
    expect(paidCompletedStageValue({
      linkedCompletedPaid: 0,
      verifiedPaidRevenue: null,
      unmatchedVerifiedPayments: 0,
    })).toBeNull()
    // A linked confirmed payment still proves that the deal was paid even if
    // its amount is missing; this count does not require inventing rubles.
    expect(paidCompletedStageValue({
      linkedCompletedPaid: 1,
      verifiedPaidRevenue: null,
      unmatchedVerifiedPayments: 0,
    })).toBe(1)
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

  it('does not silently drop foreign-currency verified payments linked to completed deals', () => {
    // Resolution intentionally excludes foreign currency without verified FX.
    // A source-linked excluded payment makes the average unknown, not smaller.
    expect(averageVerifiedPaidCompleted([
      { payments: [pay(1_000)] },
    ], inPeriod, true)).toBeNull()
    expect(averageVerifiedPaidCompleted([
      { payments: [pay(1_000)] },
    ], inPeriod, false)).toBe(1_000)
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

describe('average confirmed incoming payment uses actual payment records', () => {
  it('counts separate instalments as separate incoming payments without needing deal links', () => {
    expect(averageVerifiedIncomingPayment([
      { amountBase: 1_000 },
      { amountBase: 2_000 },
      { amountBase: 6_000 },
    ])).toBe(3_000)
  })

  it('refuses to produce a zero from no payments, unknown amounts or unsafe sums', () => {
    expect(averageVerifiedIncomingPayment([])).toBeNull()
    expect(averageVerifiedIncomingPayment([{ amountBase: 0 }])).toBe(0)
    expect(averageVerifiedIncomingPayment([{ amountBase: 2_000 }, { amountBase: null }])).toBeNull()
    expect(averageVerifiedIncomingPayment([{ amountBase: -100 }])).toBeNull()
    expect(averageVerifiedIncomingPayment([{ amountBase: Number.NaN }])).toBeNull()
    expect(averageVerifiedIncomingPayment([{ amountBase: Number.MAX_SAFE_INTEGER }, { amountBase: 1 }])).toBeNull()
  })

  it('does not understate an average when an unconverted payment was excluded', () => {
    expect(averageVerifiedIncomingPayment([{ amountBase: 5_000 }], true)).toBeNull()
    expect(averageVerifiedIncomingPayment([{ amountBase: 5_000 }], false)).toBe(5_000)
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
    const stages = buildFunnel(stageMetrics(33, 43, 43, 41), [], [], 0, inPeriod, false)
    expect(stages.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: 'sessions', value: 33 },
      { key: 'intents', value: 43 },
      { key: 'committed', value: 43 },
      { key: 'completed', value: 41 },
    ])
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null, null])
  })

  it('does not infer a 70% conversion from descending unrelated aggregates', () => {
    const stages = buildFunnel(stageMetrics(100, 70, 60, 58), [], [], 0, inPeriod, false)
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null, null])
  })

  it('counts the paid stage only when verified linked payments fall into the selected period', () => {
    // The completed outcomes are already filtered by the deal's occurrence time;
    // the linked payment dates must also be checked within the exact half-open window.
    const outcome = (date: string) => ({ state: 'completed', payments: [pay(100, date)] })
    const within = '2026-11-07T23:59:59.999Z'
    const after = '2026-11-08T00:00:00.000Z'
    const before = '2026-10-31T23:59:59.999Z'
    const actual = [outcome(within), outcome(after), outcome(before)] as unknown as Parameters<typeof buildFunnel>[1]
    const values = { ...stageMetrics(20, 10, 8, 3), verified_paid_revenue: stageMetric(100) }
    const stages = buildFunnel(values, actual, [], 0, inPeriod, false)
    expect(stages.find((stage) => stage.key === 'paid')?.value).toBe(1)
    expect(stages.find((stage) => stage.key === 'paid')?.conversionFromPrevious).toBeNull()
  })

  it('refuses to assert a paid-stage count when linked foreign-currency payments are excluded', () => {
    const values = { ...stageMetrics(20, 10, 8, 3), verified_paid_revenue: stageMetric(100) }
    const actual = [{ state: 'completed', payments: [pay(100)] }] as unknown as Parameters<typeof buildFunnel>[1]
    const known = buildFunnel(values, actual, [], 0, inPeriod, false)
    const incomplete = buildFunnel(values, actual, [], 0, inPeriod, true)
    expect(known.find((stage) => stage.key === 'paid')?.value).toBe(1)
    expect(incomplete.find((stage) => stage.key === 'paid')?.value).toBeNull()
  })

  it('keeps CRM-only counts but cannot prove transitions without joined IDs', () => {
    const stages = buildFunnel(stageMetrics(null, 20, 19, 18), [], [], 0, inPeriod, false)
    expect(stages.map((stage) => stage.key)).toEqual(['intents', 'committed', 'completed'])
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null])
  })
})
