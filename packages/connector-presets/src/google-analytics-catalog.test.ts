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

  it('adds GA4 purchase attribution, UTM, audience and exact ecommerce funnel reporting', () => {
    const preset = presetById('google-analytics')
    expect(preset?.method).toBe('api')
    if (!preset || preset.method !== 'api') throw new Error('GA4 preset missing')
    const compiled = compileOAuthPreset(preset, {
      propertyId: '5586645',
      currency: 'EUR',
      timezone: '+00:00',
    })

    expect(compiled.config.resources.map((resource) => resource.key)).toEqual(
      expect.arrayContaining([
        'purchases',
        'traffic',
        'purchase_attribution',
        'utm_performance',
        'audience_performance',
      ]),
    )

    const traffic = compiled.config.resources.find((resource) => resource.key === 'traffic')
    expect(traffic?.entityType).toBe('marketing_performance')
    expect(JSON.stringify(traffic?.body)).toContain('sessionSource')
    expect(JSON.stringify(traffic?.body)).toContain('landingPage')
    expect(JSON.stringify(traffic?.body)).toContain('itemViewEvents')
    expect(JSON.stringify(traffic?.body)).toContain('addToCarts')
    expect(JSON.stringify(traffic?.body)).toContain('checkouts')
    expect(JSON.stringify(traffic?.body)).toContain('ecommercePurchases')
    expect(JSON.stringify(traffic?.body)).toContain('transactions')
    expect(JSON.stringify(traffic?.body)).toContain('purchaseRevenue')
    expect(JSON.stringify(traffic?.body)).toContain('EUR')
    expect(compiled.fieldMaps.traffic?.sessions?.path).toBe('metricValues[0].value')
    expect(compiled.fieldMaps.traffic?.transactions?.path).toBe('metricValues[7].value')
    expect(compiled.fieldMaps.traffic?.conversionValue?.path).toBe('metricValues[8].value')

    const attribution = compiled.config.resources.find(
      (resource) => resource.key === 'purchase_attribution',
    )
    expect(JSON.stringify(attribution?.body)).toContain('"source"')
    expect(JSON.stringify(attribution?.body)).toContain('"medium"')
    expect(JSON.stringify(attribution?.body)).toContain('campaignName')
    expect(compiled.fieldMaps.purchase_attribution?.transactions?.path).toBe(
      'metricValues[1].value',
    )

    const utm = compiled.config.resources.find((resource) => resource.key === 'utm_performance')
    expect(JSON.stringify(utm?.body)).toContain('sessionManualSource')
    expect(JSON.stringify(utm?.body)).toContain('sessionManualAdContent')
    expect(JSON.stringify(utm?.body)).toContain('sessionManualTerm')
    expect(compiled.fieldMaps.utm_performance?.utm?.content).toEqual({
      path: 'dimensionValues[4].value',
    })
    expect(compiled.fieldMaps.utm_performance?.utm?.term).toEqual({
      path: 'dimensionValues[5].value',
    })

    const audience = compiled.config.resources.find(
      (resource) => resource.key === 'audience_performance',
    )
    expect(JSON.stringify(audience?.body)).toContain('newVsReturning')
    expect(compiled.fieldMaps.audience_performance?.audienceType?.path).toBe(
      'dimensionValues[1].value',
    )
  })
})
