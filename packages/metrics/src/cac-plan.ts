import type { CacChannelPlan } from '@aera/domain'
import type { CacBreakdown } from './cac'

export const CAC_PLAN_VERSION = 1

export type CacPlanComparisonStatus = 'ok' | 'exceeded' | 'unavailable'

export type CacPlanComparison = {
  channelKey: string
  targetMinor: number
  actualMinor: number | null
  /** (actual - target) / target × 100; null until CAC is trustworthy and target > 0. */
  excessPercent: number | null
  thresholdPercent: number
  status: CacPlanComparisonStatus
  /** Why the comparison cannot be used for an alert. */
  unavailableReason:
    | 'CHANNEL_NOT_IN_PERIOD'
    | 'CAC_UNAVAILABLE'
    | 'CAC_DEGRADED'
    | 'INVALID_TARGET'
    | null
}

/**
 * Compare channel CAC with the owner's plan. Plans are keyed by the same deterministic
 * attribution key as `CacRow.dimension === "channel"`; labels never participate in matching.
 * A degraded/unknown CAC is deliberately not classified as a plan breach.
 */
export function compareCacPlans(
  cac: CacBreakdown,
  plans: readonly CacChannelPlan[],
  thresholdPercent: number,
): CacPlanComparison[] {
  const channels = new Map(
    cac.rows.filter((row) => row.dimension === 'channel').map((row) => [row.key, row]),
  )
  return [...plans]
    .sort((a, b) => a.channelKey.localeCompare(b.channelKey))
    .map((plan) => {
      const row = channels.get(plan.channelKey)
      if (!Number.isSafeInteger(plan.targetMinor) || plan.targetMinor <= 0) {
        return {
          channelKey: plan.channelKey,
          targetMinor: plan.targetMinor,
          actualMinor: row?.cac ?? null,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'INVALID_TARGET' as const,
        }
      }
      if (!row) {
        return {
          channelKey: plan.channelKey,
          targetMinor: plan.targetMinor,
          actualMinor: null,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'CHANNEL_NOT_IN_PERIOD' as const,
        }
      }
      if (row.cac === null || row.availability === 'unavailable') {
        return {
          channelKey: plan.channelKey,
          targetMinor: plan.targetMinor,
          actualMinor: row.cac,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'CAC_UNAVAILABLE' as const,
        }
      }
      if (row.availability === 'degraded') {
        return {
          channelKey: plan.channelKey,
          targetMinor: plan.targetMinor,
          actualMinor: row.cac,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'CAC_DEGRADED' as const,
        }
      }
      const excessPercent = Math.round((((row.cac - plan.targetMinor) * 100) / plan.targetMinor) * 10) / 10
      return {
        channelKey: plan.channelKey,
        targetMinor: plan.targetMinor,
        actualMinor: row.cac,
        excessPercent,
        thresholdPercent,
        status: excessPercent > thresholdPercent ? ('exceeded' as const) : ('ok' as const),
        unavailableReason: null,
      }
    })
}
