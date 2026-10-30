import { describe, expect, it } from 'vitest'
import { parseRestConfig } from './config'
import { withoutPipelinePrefix } from './extract'

const config = (resource: Record<string, unknown>) =>
  parseRestConfig({
    baseUrl: 'https://api.example.com',
    auth: { kind: 'bearer' },
    resources: [
      { key: 'deals', entityType: 'opportunity', path: '/deals', idPath: 'id', ...resource },
    ],
  })

const availability = {
  path: '/settings/mode',
  valuePath: 'result',
  available: ['1'],
  unavailable: ['2'],
}

describe('resource status format and availability rules', () => {
  it('accepts the documented forms', () => {
    const parsed = config({ statusFormat: 'pipeline_prefix', availability })
    expect(parsed.ok && parsed.value.resources[0]).toMatchObject({
      statusFormat: 'pipeline_prefix',
      availability,
    })
    const plain = config({})
    expect(plain.ok && plain.value.resources[0]).not.toHaveProperty('statusFormat')
    expect(plain.ok && plain.value.resources[0]).not.toHaveProperty('availability')
    const skippable = config({ availability: { ...availability, onDenied: 'skip' } })
    expect(skippable.ok && skippable.value.resources[0]?.availability?.onDenied).toBe('skip')
    const strict = config({ availability })
    expect(strict.ok && strict.value.resources[0]?.availability).not.toHaveProperty('onDenied')
  })

  it('rejects anything else', () => {
    expect(config({ statusFormat: 'split' }).ok).toBe(false)
    for (const bad of [
      { ...availability, path: 'https://evil.example/x' },
      { ...availability, path: '/../x' },
      { ...availability, path: '/x?y=1' },
      { ...availability, valuePath: '' },
      { ...availability, available: [] },
      { ...availability, unavailable: ['1'] },
      { ...availability, available: [1] },
      { ...availability, onDenied: 'ignore' },
      { ...availability, onDenied: true },
      'yes',
    ])
      expect(config({ availability: bad }).ok, JSON.stringify(bad)).toBe(false)
  })

  it('strips only a positive funnel number prefix', () => {
    expect(withoutPipelinePrefix('C1:WON')).toBe('WON')
    expect(withoutPipelinePrefix('C12:LOSE')).toBe('LOSE')
    expect(withoutPipelinePrefix('C3:UC_K4Z1QX')).toBe('UC_K4Z1QX')
    expect(withoutPipelinePrefix('WON')).toBe('WON')
    for (const kept of ['C0:WON', 'C01:WON', 'X1:WON', 'C:WON', 'C1:', 'C1:WON:X', 'c1:WON'])
      expect(withoutPipelinePrefix(kept)).toBe(kept)
  })
})
