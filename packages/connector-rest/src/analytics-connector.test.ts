import { createRawEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createRestConnector } from './analytics-connector'
import { parseRestConfig } from './config'

describe('analytics-aware REST connector', () => {
  it('promotes minimized GA4 funnel fields into marketing performance attributes', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://analyticsdata.googleapis.com/v1beta',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'traffic',
          entityType: 'marketing_performance',
          path: '/properties/123:runReport',
          method: 'POST',
          body: {},
          responseRoot: 'rows',
          idPath: 'dimensionValues[0].value',
          createdAtPath: 'dimensionValues[0].value',
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const connector = createRestConnector({ config: parsed.value })
    const occurredAt = '2026-10-15T00:00:00.000Z'
    const payload = {
      campaign_id: 'spring',
      campaign_name: 'Spring',
      landing_page: '/pricing?utm_source=google',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'spring',
      sessions: 120,
      active_users: 100,
      engaged_sessions: 78,
      views: 340,
      add_to_carts: 24,
      checkouts: 11,
      conversions: 7,
      conversion_value_minor: 12345,
      currency: 'EUR',
    }
    const event = {
      providerEntityType: 'traffic',
      providerEntityId: '20261015:google:cpc:spring:/pricing',
      eventType: 'snapshot' as const,
      occurredAt,
      payload,
    }
    const envelope = createRawEnvelope({
      id: 'raw_1',
      workspaceId: 'ws',
      connectionId: 'conn',
      providerKey: 'rest',
      providerVersion: '1',
      connectorVersion: '1.0.0',
      mappingVersion: 1,
      event,
      receivedAt: occurredAt,
    })
    const [normalized] = await connector.normalize({ envelope, payload })
    expect(normalized?.canonicalType).toBe('marketing_performance')
    if (!normalized || normalized.canonicalType !== 'marketing_performance')
      throw new Error('marketing row missing')
    expect(normalized.attributes).toMatchObject({
      campaignId: 'spring',
      campaignName: 'Spring',
      landingPage: '/pricing?utm_source=google',
      sessions: 120,
      activeUsers: 100,
      engagedSessions: 78,
      views: 340,
      addToCarts: 24,
      checkouts: 11,
      conversions: 7,
      conversionValue: { amountMinor: 12345, currency: 'EUR' },
      utm: { source: 'google', medium: 'cpc', campaign: 'spring' },
    })
  })
  it('normalizes Metrica daily visits without inventing an advertising campaign', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://api-metrika.yandex.net/stat/v1',
      auth: { kind: 'bearer' },
      resources: [{
        key: 'traffic_by_source', entityType: 'marketing_performance',
        path: '/data', idPath: 'dimensions[0].name',
        createdAtPath: 'dimensions[0].name',
        idSuffixPaths: ['dimensions[1].name'],
      }],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const connector = createRestConnector({ config: parsed.value })
    const at = '2026-11-01T00:00:00.000Z'
    const payload = {
      sessions: 138, active_users: 91, views: 201,
      utm_source: 'organic', ad_account_id: '113697362',
    }
    const envelope = createRawEnvelope({
      id: 'raw_metrica', workspaceId: 'ws', connectionId: 'conn',
      providerKey: 'rest', providerVersion: '1', connectorVersion: '1.0.0',
      mappingVersion: 1, receivedAt: at,
      event: { providerEntityType: 'traffic_by_source',
        providerEntityId: '2026-11-01:organic', eventType: 'snapshot',
        occurredAt: at, payload },
    })
    const [normalized] = await connector.normalize({ envelope, payload })
    expect(normalized?.canonicalType).toBe('marketing_performance')
    expect(normalized?.attributes).toMatchObject({
      sessions: 138, activeUsers: 91, views: 201,
      adAccountId: '113697362', utm: { source: 'organic' },
    })
    expect(normalized?.attributes).not.toHaveProperty('campaignId')
    expect(normalized?.attributes).not.toHaveProperty('spend')
  })
})
