export type TimeSeriesPoint = { at: string; value: number }

export type PointAnomaly = {
  at: string
  value: number
  baseline: number
  relativeDeviation: number
  robustScore: number | null
  direction: 'high' | 'low'
  confidence: 'medium' | 'high'
  sampleSize: number
}

export type AnomalyOptions = {
  minimumBaselinePoints?: number
  maximumBaselinePoints?: number
  minimumRelativeDeviation?: number
  minimumRobustScore?: number
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const upper = sorted[middle]!
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + upper) / 2 : upper
}

/**
 * Detects an outlier at the latest point using a median/MAD baseline.
 * This intentionally makes no seasonality claim; that requires a longer history.
 */
export function detectLatestPointAnomaly(
  points: readonly TimeSeriesPoint[],
  options: AnomalyOptions = {},
): PointAnomaly | null {
  const minimumBaselinePoints = options.minimumBaselinePoints ?? 14
  const maximumBaselinePoints = options.maximumBaselinePoints ?? 56
  const minimumRelativeDeviation = options.minimumRelativeDeviation ?? 0.2
  const minimumRobustScore = options.minimumRobustScore ?? 4.5
  if (points.length < minimumBaselinePoints + 1) return null

  const ordered = [...points]
    .filter((point) => Number.isFinite(point.value))
    .sort((a, b) => a.at.localeCompare(b.at))
  if (ordered.length < minimumBaselinePoints + 1) return null

  const target = ordered.at(-1)!
  const baselineValues = ordered
    .slice(0, -1)
    .slice(-maximumBaselinePoints)
    .map((point) => point.value)
  if (baselineValues.length < minimumBaselinePoints) return null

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
  return {
    at: target.at,
    value: target.value,
    baseline,
    relativeDeviation,
    robustScore,
    direction: relativeDeviation > 0 ? 'high' : 'low',
    confidence: baselineValues.length >= 28 && strongSignal ? 'high' : 'medium',
    sampleSize: baselineValues.length,
  }
}
