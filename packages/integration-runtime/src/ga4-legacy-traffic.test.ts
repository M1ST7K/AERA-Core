import { describe, expect, it } from 'vitest'
import { parseRestConfig } from '@aera/connector-rest'
import { googleAnalyticsTrafficMap } from '@aera/connector-presets'
import { appendLegacyGa4Traffic } from './registry'

function savedGa4(patch: { template?: string; host?: string; client?: string; currency?: string } = {}) {
  const parsed = parseRestConfig({
    template: patch.template ?? 'google-analytics',
    baseUrl: patch.host ?? 'https://analyticsdata.googleapis.com/v1beta',
    auth: { kind: 'oauth2', client: patch.client ?? 'google-analytics' },
    resources: [{
      key: 'purchases', entityType: 'order', method: 'POST',
      path: '/properties/5586645:runReport', responseRoot: 'rows',
      body: {
        dateRanges: [{ startDate: '{{since}}', endDate: '{{now}}' }],
        dimensions: [{ name: 'transactionId' }, { name: 'date' }],
        metrics: [{ name: 'purchaseRevenue' }],
        ...(patch.currency ? { currencyCode: patch.currency } : {}),
        offset: '{{offset}}', limit: '{{limit}}',
      },
      dateFormat: 'date', maxLookbackDays: 365,
      pagination: { kind: 'offset', in: 'body' }, pageSize: 200,
      idPath: 'dimensionValues[0].value',
      createdAtPath: 'dimensionValues[1].value', timestampFormat: 'compact',
    }],
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return parsed.value
}

describe('GA4 purchases-only OAuth compatibility', () => {
  it('keeps the purchases cursor position and appends only a read-only sessions report', () => {
    const original = savedGa4()
    const result = appendLegacyGa4Traffic(original)
    expect(original.resources).toHaveLength(1)
    expect(result.resources).toHaveLength(2)
    expect(result.resources[0]).toEqual(original.resources[0])
    expect(result.auth).toEqual(original.auth)
    expect(result.resources[1]).toMatchObject({
      key: 'traffic', entityType: 'marketing_performance',
      path: '/properties/5586645:runReport', method: 'POST', responseRoot: 'rows',
      idPath: 'dimensionValues[0].value',
      idSuffixPaths: [
        'dimensionValues[3].value', 'dimensionValues[5].value',
        'dimensionValues[6].value',
      ],
    })
    const traffic = JSON.stringify(result.resources[1]?.body)
    expect(traffic).toContain('sessions')
    expect(traffic).toContain('screenPageViews')
    expect(traffic).toContain('sessionSource')
    expect(traffic).not.toContain('currencyCode')
  })

  it('never fabricates revenue currency for old OAuth grants with no currency metadata', () => {
    const withoutCurrency = googleAnalyticsTrafficMap({})
    expect(withoutCurrency.sessions.path).toBe('metricValues[0].value')
    expect(withoutCurrency).not.toHaveProperty('currency')
    expect(withoutCurrency).not.toHaveProperty('conversionValue')
    const withCurrency = appendLegacyGa4Traffic(savedGa4({ currency: 'RUB' }))
    expect((withCurrency.resources[1]?.body as Record<string, unknown>)['currencyCode'])
      .toBe('RUB')
    expect(googleAnalyticsTrafficMap({ currency: 'RUB' })).toHaveProperty('currency.fixed', 'RUB')
  })

  it('does not widen arbitrary REST origins, OAuth clients, or already upgraded sources', () => {
    const wrongHost = savedGa4({ host: 'https://example.com/v1beta' })
    const wrongClient = savedGa4({ client: 'other' })
    const wrongTemplate = savedGa4({ template: 'custom' })
    expect(appendLegacyGa4Traffic(wrongHost)).toBe(wrongHost)
    expect(appendLegacyGa4Traffic(wrongClient)).toBe(wrongClient)
    expect(appendLegacyGa4Traffic(wrongTemplate)).toBe(wrongTemplate)
    const augmented = appendLegacyGa4Traffic(savedGa4())
    expect(appendLegacyGa4Traffic(augmented)).toBe(augmented)
  })
})
