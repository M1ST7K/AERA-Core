import { describe, expect, it } from 'vitest'
import { sumKnownAmounts } from './analyze'

describe('CRM money integrity: unknown is not zero', () => {
  it('preserves a genuine zero and an empty fully-read cohort', () => {
    expect(sumKnownAmounts([])).toBe(0)
    expect(sumKnownAmounts([0])).toBe(0)
    expect(sumKnownAmounts([100, 250])).toBe(350)
  })

  it('does not publish an undercount when even one deal amount is missing', () => {
    expect(sumKnownAmounts([null])).toBeNull()
    expect(sumKnownAmounts([12500, null])).toBeNull()
    expect(sumKnownAmounts([null, 0])).toBeNull()
  })

  it('refuses nonfinite money values rather than presenting NaN/Infinity to customers', () => {
    expect(sumKnownAmounts([Number.NaN])).toBeNull()
    expect(sumKnownAmounts([Infinity, 100])).toBeNull()
  })
})
