import { describe, expect, it } from 'vitest'
import { correlateDailySeries, correlationEvidenceScore } from './correlation'

const days = (values: number[]) =>
  values.map((value, index) => ({
    at: `2026-09-${String(index + 1).padStart(2, '0')}`,
    value,
  }))

describe('daily statistical correlation', () => {
  it('detects strong inverse co-movement without making a causality claim', () => {
    const business = days([100, 95, 90, 85, 80, 75, 70, 65, 60, 55])
    const technical = days([10, 15, 20, 25, 30, 35, 40, 45, 50, 55])
    const result = correlateDailySeries(business, technical)
    expect(result).not.toBeNull()
    expect(result!.coefficient).toBeCloseTo(-1, 6)
    expect(result!.sampleSize).toBe(10)
    expect(correlationEvidenceScore(result!)).toBeGreaterThan(0.85)
  })

  it('averages multiple technical samples on the same day', () => {
    const business = days([10, 20, 30, 40, 50, 60, 70])
    const technical = business.flatMap((point, index) => [
      { at: `${point.at}T08:00:00.000Z`, value: index * 10 + 9 },
      { at: `${point.at}T18:00:00.000Z`, value: index * 10 + 11 },
    ])
    const result = correlateDailySeries(business, technical)
    expect(result?.coefficient).toBeCloseTo(1, 6)
    expect(result?.sampleSize).toBe(7)
  })

  it('refuses correlation when history or variance is insufficient', () => {
    expect(correlateDailySeries(days([1, 2, 3]), days([3, 2, 1]))).toBeNull()
    expect(
      correlateDailySeries(days([1, 1, 1, 1, 1, 1, 1]), days([1, 2, 3, 4, 5, 6, 7])),
    ).toBeNull()
  })
})
