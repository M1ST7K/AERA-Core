import type { Period } from '@aera/domain'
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

/** Workspace-level CAC plan evaluation for a completed business period after its grace window. */
export type MatureCacPlan = {
  version: number
  period: Period
  /** Workspace timezone used to build the business-period boundaries and display their dates. */
  timezone: string
  matureAt: string
  currency: string
  thresholdPercent: number
  /** False when current source health/freshness makes the historical CAC unsafe to alert on. */
  trustworthy: boolean
  comparisons: CacPlanComparison[]
}

/**
 * Compare channel CAC with the owner's plan. Plans are keyed by the same deterministic
 * attribution key as `CacRow.dimension === "channel"`; labels never participate in matching.
 * A degraded/unknown CAC is deliberately not classified as a plan breach.
 */
export function compareCacPlans(
  cac: CacBreakdown,
  plans: Readonly<Record<string, number>>,
  thresholdPercent: number,
): CacPlanComparison[] {
  const channels = new Map(
    cac.rows.filter((row) => row.dimension === 'channel').map((row) => [row.key, row]),
  )
  return Object.entries(plans)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([channelKey, targetMinor]) => {
      const row = channels.get(channelKey)
      if (!Number.isSafeInteger(targetMinor) || targetMinor <= 0) {
        return {
          channelKey,
          targetMinor,
          actualMinor: row?.cac ?? null,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'INVALID_TARGET' as const,
        }
      }
      if (!row) {
        return {
          channelKey,
          targetMinor,
          actualMinor: null,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'CHANNEL_NOT_IN_PERIOD' as const,
        }
      }
      if (row.cac === null || row.availability === 'unavailable') {
        return {
          channelKey,
          targetMinor,
          actualMinor: row.cac,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'CAC_UNAVAILABLE' as const,
        }
      }
      if (row.availability === 'degraded') {
        return {
          channelKey,
          targetMinor,
          actualMinor: row.cac,
          excessPercent: null,
          thresholdPercent,
          status: 'unavailable' as const,
          unavailableReason: 'CAC_DEGRADED' as const,
        }
      }
      const rawExcessPercent = ((row.cac - targetMinor) * 100) / targetMinor
      const excessPercent = Math.round(rawExcessPercent * 10) / 10
      return {
        channelKey,
        targetMinor,
        actualMinor: row.cac,
        excessPercent,
        thresholdPercent,
        status: rawExcessPercent > thresholdPercent ? ('exceeded' as const) : ('ok' as const),
        unavailableReason: null,
      }
    })
}
