import { describe, expect, it } from 'vitest'

describe('funnel runtime module boundary', () => {
  it('loads through native ESM bindings without importing path helpers from extract', async () => {
    const module = await import('./funnel')
    expect(module.createRestFunnelProvider).toBeTypeOf('function')
  })
})
