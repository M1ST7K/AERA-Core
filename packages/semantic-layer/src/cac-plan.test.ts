import type { Analysis } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { matureCacTrustworthy } from './cac-plan'

const analysis = (
  cac: Analysis['metrics']['cac']['availability'],
  sessions: Analysis['metrics']['sessions']['availability'],
) =>
  ({
    metrics: {
      cac: { availability: cac },
      sessions: { availability: sessions },
    },
  }) as unknown as Pick<Analysis, 'metrics'>

describe('matureCacTrustworthy', () => {
  it('requires both aggregate CAC and session attribution to be trustworthy', () => {
    expect(matureCacTrustworthy(analysis('available', 'available'))).toBe(true)
    expect(matureCacTrustworthy(analysis('degraded', 'available'))).toBe(false)
    expect(matureCacTrustworthy(analysis('available', 'degraded'))).toBe(false)
    expect(matureCacTrustworthy(analysis('available', 'unavailable'))).toBe(false)
  })
})
