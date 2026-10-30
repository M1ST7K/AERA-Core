import { isTimeZone } from '@aera/domain'
import {
  analyze,
  businessPeriod,
  CAC_PLAN_VERSION,
  compareCacPlans,
  DEFAULT_RECONCILIATION_THRESHOLD_PERCENT,
  RECONCILIATION_GRACE_DAYS,
  type Analysis,
  type AnalysisInput,
  type MatureCacPlan,
} from '@aera/metrics'

const DAY_MS = 86_400_000

/**
 * Channel CAC depends on deterministic session attribution as well as spend and paid customers.
 * The aggregate CAC metric covers spend/payment health; the sessions metric is the canonical
 * health/freshness gate for the tracking sources that supply channel attribution.
 */
export function matureCacTrustworthy(analysis: Pick<Analysis, 'metrics'>): boolean {
  return (
    analysis.metrics.cac.availability === 'available' &&
    analysis.metrics.sessions.availability === 'available'
  )
}

/**
 * Latest completed business period whose advertising grace window has elapsed. CAC depends on
 * ad spend and acquired customers; the existing advertising grace (7 days) is the longest of
 * the reconciliation windows and therefore the conservative point at which to alert.
 *
 * We still return an untrustworthy snapshot instead of silently falling back to an older period:
 * a stale/degraded latest mature period must suppress an alert, not resurrect an older breach.
 */
export function latestMatureCacPlan(input: AnalysisInput): MatureCacPlan | null {
  const plans = input.workspace.cacChannelPlans ?? {}
  if (Object.keys(plans).length === 0) return null

  const reportingPeriod = input.workspace.reportingPeriod ?? 'calendar_month'
  const timezone = isTimeZone(input.workspace.timezone) ? input.workspace.timezone : 'UTC'
  const thresholdPercent =
    input.workspace.reconciliationThresholdPercent ?? DEFAULT_RECONCILIATION_THRESHOLD_PERCENT

  for (let offset = 1; offset <= 3; offset += 1) {
    const period = businessPeriod(reportingPeriod, timezone, input.now, offset)
    const matureAt = new Date(
      Date.parse(period.to) + RECONCILIATION_GRACE_DAYS.advertising * DAY_MS,
    ).toISOString()
    if (input.now.getTime() < Date.parse(matureAt)) continue

    const analysis = analyze(input, period)
    return {
      version: CAC_PLAN_VERSION,
      period,
      timezone,
      matureAt,
      currency: input.workspace.baseCurrency,
      thresholdPercent,
      trustworthy: matureCacTrustworthy(analysis),
      comparisons: compareCacPlans(analysis.cac, plans, thresholdPercent),
    }
  }
  return null
}
