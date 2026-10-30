import type { CacPlanComparison } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { gateCacPlanComparisons } from './cac-plan-comparisons'

const comparison: CacPlanComparison = {
  channelKey: 'google:paid',
  targetMinor: 10_000,
  actualMinor: 15_000,
  excessPercent: 50,
  thresholdPercent: 20,
  status: 'exceeded',
  unavailableReason: null,
}

describe('gateCacPlanComparisons', () => {
  it('preserves definitive comparisons only when aggregate CAC is available', () => {
    expect(gateCacPlanComparisons([comparison], 'available')).toEqual([comparison])
  })

  it('suppresses a definitive verdict when aggregate CAC is degraded', () => {
    expect(gateCacPlanComparisons([comparison], 'degraded')).toEqual([
      {
        ...comparison,
        excessPercent: null,
        status: 'unavailable',
        unavailableReason: 'CAC_DEGRADED',
      },
    ])
  })

  it('suppresses a definitive verdict when aggregate CAC is unavailable', () => {
    expect(gateCacPlanComparisons([comparison], 'unavailable')).toEqual([
      {
        ...comparison,
        excessPercent: null,
        status: 'unavailable',
        unavailableReason: 'CAC_UNAVAILABLE',
      },
    ])
  })
})
