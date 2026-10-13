import { describe, expect, it } from 'vitest'
import { presetById, presetCatalog } from './index'

describe('Google Analytics effective catalog contract', () => {
  it('requires both Google Analytics APIs in the exported preset notes', () => {
    const preset = presetById('google-analytics')
    expect(preset?.notes?.en).toContain('Google Analytics Data API')
    expect(preset?.notes?.en).toContain('Google Analytics Admin API')
    expect(preset?.notes?.ru).toContain('Google Analytics Data API')
    expect(preset?.notes?.ru).toContain('Google Analytics Admin API')
  })

  it('publishes the same prerequisites through the generated catalog', () => {
    const preset = presetCatalog().presets.find((candidate) => candidate.id === 'google-analytics')
    expect(JSON.stringify(preset)).toContain('Google Analytics Data API')
    expect(JSON.stringify(preset)).toContain('Google Analytics Admin API')
  })
})
