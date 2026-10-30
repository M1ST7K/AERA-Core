import type { CacPlanComparison } from '@aera/metrics'

export type CacAggregateAvailability = 'available' | 'degraded' | 'unavailable'

/**
 * Channel rows can still be numerically computable when the aggregate CAC is degraded because
 * payment-source health/freshness is evaluated at the aggregate metric boundary. Never expose a
 * definitive ok/exceeded verdict when that authoritative aggregate verdict is not trustworthy.
 */
export function gateCacPlanComparisons(
  comparisons: CacPlanComparison[],
  availability: CacAggregateAvailability,
): CacPlanComparison[] {
  if (availability === 'available') return comparisons
  const unavailableReason = availability === 'degraded' ? 'CAC_DEGRADED' : 'CAC_UNAVAILABLE'
  return comparisons.map((comparison) => ({
    ...comparison,
    excessPercent: null,
    status: 'unavailable',
    unavailableReason,
  }))
}
