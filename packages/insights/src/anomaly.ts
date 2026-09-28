export type TimeSeriesPoint = { at: string; value: number }

export type AnomalyDetectorType =
  'static_threshold' | 'rolling_mean_std' | 'median_mad' | 'seasonal_weekday_median_mad'

export type PointAnomaly = {
  at: string
  value: number
  baseline: number
  relativeDeviation: number
  robustScore: number | null
  standardScore?: number
  direction: 'high' | 'low'
  confidence: 'medium' | 'high'
  sampleSize: number
  detectorType: AnomalyDetectorType
}

export type AnomalyOptions = {
  minimumBaselinePoints?: number
  maximumBaselinePoints?: number
  minimumRelativeDeviation?: number
  minimumRobustScore?: number
  seasonLengthDays?: number
  minimumSeasonalCycles?: number
  maximumSeasonalCycles?: number
  /** Explicit absolute limits are evaluated before learned baselines. Values must be positive. */
  staticLowerThreshold?: number
  staticUpperThreshold?: number
  rollingWindowPoints?: number
  minimumRollingStandardDeviations?: number
}

const DAY_MS = 86_400_000

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const upper = sorted[middle]!
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + upper) / 2 : upper
}

function evaluateBaseline(
  target: TimeSeriesPoint,
  baselineValues: readonly number[],
  detectorType: AnomalyDetectorType,
  minimumRelativeDeviation: number,
  minimumRobustScore: number,
): PointAnomaly | null {
  const baseline = median(baselineValues)
  // A zero baseline cannot support a meaningful relative revenue claim.
  if (baseline <= 0) return null
  const relativeDeviation = (target.value - baseline) / baseline
  if (Math.abs(relativeDeviation) < minimumRelativeDeviation) return null

  const absoluteDeviations = baselineValues.map((value) => Math.abs(value - baseline))
  const mad = median(absoluteDeviations)
  const robustScore = mad === 0 ? null : (0.6745 * Math.abs(target.value - baseline)) / mad
  if (robustScore !== null && robustScore < minimumRobustScore) return null

  const strongSignal = robustScore === null ? Math.abs(relativeDeviation) >= 0.5 : robustScore >= 8
  const highConfidenceMinimum = detectorType === 'seasonal_weekday_median_mad' ? 6 : 28
  return {
    at: target.at,
    value: target.value,
    baseline,
    relativeDeviation,
    robustScore,
    direction: relativeDeviation > 0 ? 'high' : 'low',
    confidence: baselineValues.length >= highConfidenceMinimum && strongSignal ? 'high' : 'medium',
    sampleSize: baselineValues.length,
    detectorType,
  }
}

function seasonalBaseline(
  ordered: readonly TimeSeriesPoint[],
  seasonLengthDays: number,
  maximumSeasonalCycles: number,
): number[] {
  const target = ordered.at(-1)
  if (!target) return []
  const targetAt = Date.parse(`${target.at.slice(0, 10)}T00:00:00.000Z`)
  if (!Number.isFinite(targetAt)) return []

  return ordered
    .slice(0, -1)
    .flatMap((point) => {
      const at = Date.parse(`${point.at.slice(0, 10)}T00:00:00.000Z`)
      if (!Number.isFinite(at)) return []
      const daysAgo = Math.round((targetAt - at) / DAY_MS)
      if (
        daysAgo <= 0 ||
        daysAgo % seasonLengthDays !== 0 ||
        daysAgo / seasonLengthDays > maximumSeasonalCycles
      )
        return []
      return [point.value]
    })
    .slice(-maximumSeasonalCycles)
}

function staticThresholdAnomaly(
  target: TimeSeriesPoint,
  lower: number | undefined,
  upper: number | undefined,
): PointAnomaly | null {
  const threshold =
    lower !== undefined && Number.isFinite(lower) && lower > 0 && target.value < lower
      ? lower
      : upper !== undefined && Number.isFinite(upper) && upper > 0 && target.value > upper
        ? upper
        : null
  if (threshold === null) return null
  const relativeDeviation = (target.value - threshold) / threshold
  return {
    at: target.at,
    value: target.value,
    baseline: threshold,
    relativeDeviation,
    robustScore: null,
    direction: relativeDeviation > 0 ? 'high' : 'low',
    confidence: 'high',
    sampleSize: 0,
    detectorType: 'static_threshold',
  }
}

function rollingMeanAnomaly(
  target: TimeSeriesPoint,
  values: readonly number[],
  minimumRelativeDeviation: number,
  minimumStandardDeviations: number,
): PointAnomaly | null {
  if (values.length === 0) return null
  const baseline = values.reduce((sum, value) => sum + value, 0) / values.length
  if (baseline <= 0) return null
  const relativeDeviation = (target.value - baseline) / baseline
  if (Math.abs(relativeDeviation) < minimumRelativeDeviation) return null
  const variance = values.reduce((sum, value) => sum + (value - baseline) ** 2, 0) / values.length
  const standardDeviation = Math.sqrt(variance)
  if (standardDeviation === 0) return null
  const standardScore = Math.abs(target.value - baseline) / standardDeviation
  if (standardScore < minimumStandardDeviations) return null
  return {
    at: target.at,
    value: target.value,
    baseline,
    relativeDeviation,
    robustScore: null,
    standardScore,
    direction: relativeDeviation > 0 ? 'high' : 'low',
    confidence: values.length >= 28 && standardScore >= 4 ? 'high' : 'medium',
    sampleSize: values.length,
    detectorType: 'rolling_mean_std',
  }
}

/**
 * Detects an outlier at the latest point using an interpretable robust baseline.
 *
 * With enough history, the detector compares the target with matching points from previous
 * weekly cycles. Otherwise it falls back to a median/MAD baseline. Neither detector makes a
 * causal claim.
 */
export function detectLatestPointAnomaly(
  points: readonly TimeSeriesPoint[],
  options: AnomalyOptions = {},
): PointAnomaly | null {
  const minimumBaselinePoints = options.minimumBaselinePoints ?? 14
  const maximumBaselinePoints = options.maximumBaselinePoints ?? 56
  const minimumRelativeDeviation = options.minimumRelativeDeviation ?? 0.2
  const minimumRobustScore = options.minimumRobustScore ?? 4.5
  const seasonLengthDays = options.seasonLengthDays ?? 7
  const minimumSeasonalCycles = options.minimumSeasonalCycles ?? 4
  const maximumSeasonalCycles = options.maximumSeasonalCycles ?? 8
  const rollingWindowPoints = options.rollingWindowPoints ?? maximumBaselinePoints
  const minimumRollingStandardDeviations = options.minimumRollingStandardDeviations ?? 3

  const ordered = [...points]
    .filter((point) => Number.isFinite(point.value))
    .sort((a, b) => a.at.localeCompare(b.at))
  if (ordered.length === 0) return null

  const target = ordered.at(-1)!
  const thresholdAnomaly = staticThresholdAnomaly(
    target,
    options.staticLowerThreshold,
    options.staticUpperThreshold,
  )
  if (thresholdAnomaly) return thresholdAnomaly
  if (ordered.length < Math.min(minimumBaselinePoints, minimumSeasonalCycles) + 1) return null

  const seasonalValues = seasonalBaseline(ordered, seasonLengthDays, maximumSeasonalCycles)
  if (seasonalValues.length >= minimumSeasonalCycles)
    return evaluateBaseline(
      target,
      seasonalValues,
      'seasonal_weekday_median_mad',
      minimumRelativeDeviation,
      minimumRobustScore,
    )

  if (ordered.length < minimumBaselinePoints + 1) return null
  const baselineValues = ordered
    .slice(0, -1)
    .slice(-maximumBaselinePoints)
    .map((point) => point.value)
  if (baselineValues.length < minimumBaselinePoints) return null

  const rolling = rollingMeanAnomaly(
    target,
    baselineValues.slice(-Math.max(1, rollingWindowPoints)),
    minimumRelativeDeviation,
    minimumRollingStandardDeviations,
  )
  if (rolling) return rolling

  return evaluateBaseline(
    target,
    baselineValues,
    'median_mad',
    minimumRelativeDeviation,
    minimumRobustScore,
  )
}
