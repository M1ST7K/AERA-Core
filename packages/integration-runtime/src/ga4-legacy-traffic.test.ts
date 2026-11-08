import { describe, expect, it } from 'vitest'
import { createRawEnvelope } from '@aera/connector-sdk'
import { createRestConnector, parseRestConfig } from '@aera/connector-rest'
import { googleAnalyticsTrafficMap } from '@aera/connector-presets'
import { appendLegacyGa4Traffic } from './registry'

function savedGa4(
  patch: { template?: string; host?: string; client?: string; currency?: string } = {},
) {
  const parsed = parseRestConfig({
    template: patch.template ?? 'google-analytics',
    baseUrl: patch.host ?? 'https://analyticsdata.googleapis.com/v1beta',
    auth: { kind: 'oauth2', client: patch.client ?? 'google-analytics' },
    resources: [
      {
        key: 'purchases',
        entityType: 'order',
        method: 'POST',
        path: '/properties/5586645:runReport',
        responseRoot: 'rows',
        body: {
          dateRanges: [{ startDate: '{{since}}', endDate: '{{now}}' }],
          dimensions: [{ name: 'transactionId' }, { name: 'date' }],
          metrics: [{ name: 'purchaseRevenue' }],
          ...(patch.currency ? { currencyCode: patch.currency } : {}),
          offset: '{{offset}}',
          limit: '{{limit}}',
        },
        dateFormat: 'date',
        maxLookbackDays: 365,
        pagination: { kind: 'offset', in: 'body' },
        pageSize: 200,
        idPath: 'dimensionValues[0].value',
        createdAtPath: 'dimensionValues[1].value',
        timestampFormat: 'compact',
      },
    ],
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
      key: 'traffic',
      entityType: 'marketing_performance',
      path: '/properties/5586645:runReport',
      method: 'POST',
      responseRoot: 'rows',
      idPath: 'dimensionValues[0].value',
      idSuffixPaths: [
        'dimensionValues[3].value',
        'dimensionValues[5].value',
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
    expect((withCurrency.resources[1]?.body as Record<string, unknown>)['currencyCode']).toBe('RUB')
    expect(googleAnalyticsTrafficMap({ currency: 'RUB' })).toHaveProperty('currency.fixed', 'RUB')
  })

  it('normalizes historical GA4 organic visits without inventing an advertising campaign', async () => {
    const legacy = appendLegacyGa4Traffic(savedGa4())
    const connector = createRestConnector({
      // HTTP fixture uses a static test-only Bearer header; production remains OAuth.
      config: { ...legacy, auth: { kind: 'bearer' } },
      defaultFieldMaps: { traffic: googleAnalyticsTrafficMap({}) },
      transport: async () => ({
        status: 200,
        headers: {},
        bytes: 200,
        durationMs: 1,
        body: {
          rows: [
            {
              dimensionValues: [
                { value: '20261107' },
                { value: 'google' },
                { value: 'organic' },
                { value: 'google / organic' },
                { value: '(not set)' },
                { value: '(not set)' },
                { value: '/home' },
              ],
              metricValues: [
                { value: '13' },
                { value: '9' },
                { value: '8' },
                { value: '21' },
                { value: '2' },
                { value: '1' },
                { value: '0' },
                { value: '0' },
              ],
            },
          ],
        },
      }),
    })
    const ctx = {
      workspaceId: 'workspace',
      connectionId: 'ga4',
      credentials: { token: 'test-only' },
      config: {},
      historyFrom: '2026-11-01T00:00:00.000Z',
      now: () => new Date('2026-11-08T00:00:00.000Z'),
      logger: { info() {}, warn() {}, error() {} },
    }
    const cursor = JSON.stringify({ v: 1, r: 1, page: null, seen: 0, hw: {}, pending: {} })
    const scanned = await connector.runIncrementalSync(ctx, cursor)
    expect(scanned.events).toHaveLength(1)
    const event = scanned.events[0]!
    expect(event.payload).toMatchObject({
      sessions: 13,
      active_users: 9,
      views: 21,
      utm_source: 'google',
    })
    const envelope = createRawEnvelope({
      id: 'raw_ga4_traffic',
      workspaceId: 'workspace',
      connectionId: 'ga4',
      providerKey: 'rest-api',
      providerVersion: '1',
      connectorVersion: '1.0.0',
      mappingVersion: null,
      receivedAt: ctx.now().toISOString(),
      event,
    })
    const normalized = await connector.normalize({ envelope, payload: event.payload })
    expect(normalized[0]).toMatchObject({
      canonicalType: 'marketing_performance',
      attributes: { sessions: 13, activeUsers: 9, views: 21 },
    })
    expect(normalized[0]?.attributes).not.toHaveProperty('spend')
    // GA4 permits non-ad traffic where the campaign ID is absent altogether.
    const missingCampaign = { ...event.payload }
    delete missingCampaign['campaign_id']
    const organic = await connector.normalize({ envelope, payload: missingCampaign })
    expect(organic[0]?.attributes).not.toHaveProperty('campaignId')
    const organicTraffic = organic[0]
    if (!organicTraffic || organicTraffic.canonicalType !== 'marketing_performance')
      throw new Error('Expected canonical site traffic')
    expect(organicTraffic.attributes.sessions).toBe(13)
  })

  it('does not widen arbitrary REST origins, OAuth clients, or already upgraded sources', () => {
    const wrongHost = savedGa4({ host: 'https://example.com/v1beta' })
    const wrongClient = savedGa4({ client: 'other' })
    const wrongTemplate = savedGa4({ template: 'custom' })
    expect(appendLegacyGa4Traffic(wrongHost)).toBe(wrongHost)
    expect(appendLegacyGa4Traffic(wrongClient)).toBe(wrongClient)
    expect(appendLegacyGa4Traffic(wrongTemplate)).toBe(wrongTemplate)
    const valid = savedGa4()
    const changedPurchase = {
      ...valid,
      resources: [
        {
          ...valid.resources[0]!,
          body: {
            ...(valid.resources[0]!.body as Record<string, unknown>),
            metrics: [{ name: 'engagementRate' }],
          },
        },
      ],
    }
    expect(appendLegacyGa4Traffic(changedPurchase)).toBe(changedPurchase)
    const augmented = appendLegacyGa4Traffic(savedGa4())
    expect(appendLegacyGa4Traffic(augmented)).toBe(augmented)
  })
})
