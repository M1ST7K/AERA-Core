import { describe, expect, it } from 'vitest'
import { revenueControlCheckoutDto } from './revenue-control'

describe('Revenue Control checkout contract', () => {
  it.each([
    ['TBANK', false, false],
    ['TBANK', true, true],
    ['CLOUDPAYMENTS', false, false],
    ['CLOUDPAYMENTS', true, true],
    ['YOOKASSA', false, false],
    ['YOOKASSA', true, false],
    ['NONE', false, false],
    ['NONE', true, false],
  ] as const)('projects %s providerReady=%s as ready=%s', (provider, providerReady, ready) => {
    expect(revenueControlCheckoutDto({ provider, providerReady })).toEqual({ provider, ready })
  })
})
