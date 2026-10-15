import { createRawEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createRestConnector } from './analytics-connector'
import { parseRestConfig } from './config'

describe('analytics-aware REST connector', () => {
  it('promotes minimized GA4 acquisition, audience and funnel fields', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://analyticsdata.googleapis.com/v1beta',
      auth: { kind: 'bearer' },
      template: 'google-analytics',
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
      event_type: 'purchase',
      event_count: 7,
      landing_page: '/pricing',
      audience_type: 'returning',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'spring',
      utm_content: 'hero',
      utm_term: 'aera analytics',
      sessions: 120,
      active_users: 100,
      engaged_sessions: 78,
      views: 340,
      add_to_carts: 24,
      checkouts: 11,
      transactions: 7,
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
      eventType: 'purchase',
      eventCount: 7,
      landingPage: '/pricing',
      audienceType: 'returning',
      sessions: 120,
      activeUsers: 100,
      engagedSessions: 78,
      views: 340,
      addToCarts: 24,
      checkouts: 11,
      transactions: 7,
      conversions: 7,
      conversionValue: { amountMinor: 12345, currency: 'EUR' },
      utm: {
        source: 'google',
        medium: 'cpc',
        campaign: 'spring',
        content: 'hero',
        term: 'aera analytics',
      },
    })
  })

  it('does not promote analytics-only payload fields for unrelated REST templates', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://example.com',
      auth: { kind: 'bearer' },
      template: 'other-provider',
      resources: [
        {
          key: 'report',
          entityType: 'marketing_performance',
          path: '/report',
          responseRoot: 'rows',
          idPath: 'id',
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const connector = createRestConnector({ config: parsed.value })
    const occurredAt = '2026-10-15T00:00:00.000Z'
    const payload = { campaign_id: 'campaign', sessions: 12 }
    const envelope = createRawEnvelope({
      id: 'raw_2',
      workspaceId: 'ws',
      connectionId: 'conn',
      providerKey: 'rest',
      providerVersion: '1',
      connectorVersion: '1.0.0',
      mappingVersion: 1,
      event: {
        providerEntityType: 'report',
        providerEntityId: '1',
        eventType: 'snapshot',
        occurredAt,
        payload,
      },
      receivedAt: occurredAt,
    })
    const [normalized] = await connector.normalize({ envelope, payload })
    if (!normalized || normalized.canonicalType !== 'marketing_performance')
      throw new Error('marketing row missing')
    expect(normalized.attributes.sessions).toBeUndefined()
  })
})
