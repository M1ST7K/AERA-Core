import { describe, expect, it } from 'vitest'
import { refundedPaymentStatus } from './payment'

describe('payment domain', () => {
  it('derives partial and full refund state without changing subscription access', () => {
    expect(refundedPaymentStatus({ amountMinor: 699_000, refundedMinor: 0 })).toBe('SUCCEEDED')
    expect(refundedPaymentStatus({ amountMinor: 699_000, refundedMinor: 100_000 })).toBe(
      'PARTIALLY_REFUNDED',
    )
    expect(refundedPaymentStatus({ amountMinor: 699_000, refundedMinor: 699_000 })).toBe(
      'REFUNDED',
    )
  })
})
