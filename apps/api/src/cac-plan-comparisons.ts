import type { CacPlanComparison } from '@aera/metrics'

export type CacAggregateAvailability = 'available' | 'degraded' | 'unavailable'

/**
 * Channel rows can still be numerically computable when aggregate CAC or attribution inputs are
 * untrustworthy. Never expose a definitive ok/exceeded verdict unless both the aggregate CAC and
 * session-attribution inputs are available.
 */
export function gateCacPlanComparisons(
  comparisons: CacPlanComparison[],
  cacAvailability: CacAggregateAvailability,
  attributionAvailability: CacAggregateAvailability = 'available',
): CacPlanComparison[] {
  if (cacAvailability === 'available' && attributionAvailability === 'available') return comparisons
  const unavailableReason =
    cacAvailability === 'unavailable' ? 'CAC_UNAVAILABLE' : 'CAC_DEGRADED'
  return comparisons.map((comparison) => ({
    ...comparison,
    excessPercent: null,
    status: 'unavailable',
    unavailableReason,
  }))
}
