export type CorrelationPoint = { at: string; value: number }

export type CorrelationResult = {
  coefficient: number
  sampleSize: number
}

/**
 * Pearson correlation over shared calendar days.
 *
 * This is deliberately descriptive only. A high absolute coefficient is evidence of
 * co-movement, never proof that one series caused the other.
 */
export function correlateDailySeries(
  business: readonly CorrelationPoint[],
  technical: readonly CorrelationPoint[],
  minimumSamples = 7,
): CorrelationResult | null {
  const businessByDay = new Map(business.map((point) => [point.at.slice(0, 10), point.value]))
  const technicalByDay = new Map<string, number[]>()
  for (const point of technical) {
    if (!Number.isFinite(point.value)) continue
    const day = point.at.slice(0, 10)
    technicalByDay.set(day, [...(technicalByDay.get(day) ?? []), point.value])
  }

  const paired = [...technicalByDay]
    .flatMap(([day, values]) => {
      const businessValue = businessByDay.get(day)
      if (businessValue === undefined || !Number.isFinite(businessValue)) return []
      const technicalValue = values.reduce((sum, value) => sum + value, 0) / values.length
      return [{ x: businessValue, y: technicalValue }]
    })
    .filter((pair) => Number.isFinite(pair.x) && Number.isFinite(pair.y))

  if (paired.length < minimumSamples) return null

  const meanX = paired.reduce((sum, pair) => sum + pair.x, 0) / paired.length
  const meanY = paired.reduce((sum, pair) => sum + pair.y, 0) / paired.length
  let covariance = 0
  let varianceX = 0
  let varianceY = 0
  for (const pair of paired) {
    const dx = pair.x - meanX
    const dy = pair.y - meanY
    covariance += dx * dy
    varianceX += dx * dx
    varianceY += dy * dy
  }
  if (varianceX === 0 || varianceY === 0) return null
  const coefficient = covariance / Math.sqrt(varianceX * varianceY)
  if (!Number.isFinite(coefficient)) return null

  return {
    coefficient: Math.max(-1, Math.min(1, coefficient)),
    sampleSize: paired.length,
  }
}

export function correlationEvidenceScore(result: CorrelationResult): number {
  const sampleStrength = Math.min(1, result.sampleSize / 14)
  return Math.min(1, Math.abs(result.coefficient) * (0.65 + 0.35 * sampleStrength))
}
