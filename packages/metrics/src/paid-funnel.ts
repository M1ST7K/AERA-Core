/**
 * The paid funnel stage counts completed deals with verified linked payments, not rubles.
 * If verified money exists but there is no reliable deal↔payment reconciliation, zero
 * must not be presented as "zero paid deals". Keep it unknown until linking is resolved.
 */
export function paidCompletedStageValue(input: {
  linkedCompletedPaid: number
  verifiedPaidRevenue: number | null
  unmatchedVerifiedPayments: number
}): number | null {
  if (input.unmatchedVerifiedPayments > 0) return null
  if (input.linkedCompletedPaid === 0 && (input.verifiedPaidRevenue ?? 0) > 0) return null
  return input.linkedCompletedPaid
}
