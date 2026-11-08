import { describe, expect, it } from 'vitest'
import { paidCompletedStageValue } from './paid-funnel'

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
