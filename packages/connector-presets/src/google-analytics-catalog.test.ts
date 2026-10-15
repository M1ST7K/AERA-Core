import { describe, expect, it } from 'vitest'
import { compileOAuthPreset, presetById, presetCatalog } from './index'

describe('Google Analytics exported catalog contract', () => {
  it('requires both Google Analytics APIs in the effective preset notes', () => {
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

  it('adds GA4 acquisition, landing-page and ecommerce funnel reporting', () => {
    const preset = presetById('google-analytics')
    expect(preset?.method).toBe('api')
    if (!preset || preset.method !== 'api') throw new Error('GA4 preset missing')
    const compiled = compileOAuthPreset(preset, {
      propertyId: '5586645',
      currency: 'EUR',
      timezone: '+00:00',
    })
    const traffic = compiled.config.resources.find((resource) => resource.key === 'traffic')
    expect(traffic?.entityType).toBe('marketing_performance')
    expect(JSON.stringify(traffic?.body)).toContain('sessionSource')
    expect(JSON.stringify(traffic?.body)).toContain('landingPagePlusQueryString')
    expect(JSON.stringify(traffic?.body)).toContain('addToCarts')
    expect(JSON.stringify(traffic?.body)).toContain('checkouts')
    expect(JSON.stringify(traffic?.body)).toContain('ecommercePurchases')
    expect(JSON.stringify(traffic?.body)).toContain('purchaseRevenue')
    expect(JSON.stringify(traffic?.body)).toContain('EUR')
    expect(compiled.fieldMaps.traffic?.sessions?.path).toBe('metricValues[0].value')
    expect(compiled.fieldMaps.traffic?.conversionValue?.path).toBe('metricValues[7].value')
  })
})
