import { createRawEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createRestConnector } from './analytics-connector'
import { parseRestConfig } from './config'
import { validateMapping } from './mapping'

describe('analytics-aware REST connector', () => {
  it('requires a campaign for mapped ad spend but not organic website counters', () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://api-metrika.yandex.net/stat/v1',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'daily',
          entityType: 'marketing_performance',
          path: '/data',
          idPath: 'dimensions[0].name',
          createdAtPath: 'dimensions[0].name',
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const traffic = validateMapping(
      parsed.value,
      {
        daily: { sessions: { path: 'metrics[0]' } },
      },
      {},
      { daily: [] },
    )
    expect(traffic.issues.some((issue) => issue.code === 'CAMPAIGN_REQUIRED')).toBe(false)
    const paid = validateMapping(
      parsed.value,
      {
        daily: { amount: { path: 'cost', unit: 'major' }, currency: { fixed: 'RUB' } },
      },
      {},
      { daily: [] },
    )
    expect(paid.issues).toContainEqual(
      expect.objectContaining({
        field: 'campaignId',
        code: 'CAMPAIGN_REQUIRED',
      }),
    )
  })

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
      resources: [
        {
          key: 'traffic_by_source',
          entityType: 'marketing_performance',
          path: '/data',
          idPath: 'dimensions[0].name',
          createdAtPath: 'dimensions[0].name',
          idSuffixPaths: ['dimensions[1].id'],
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const connector = createRestConnector({ config: parsed.value })
    const at = '2026-11-01T00:00:00.000Z'
    const payload = {
      sessions: 138,
      active_users: 91,
      views: 201,
      utm_source: 'organic',
      ad_account_id: '113697362',
    }
    const envelope = createRawEnvelope({
      id: 'raw_metrica',
      workspaceId: 'ws',
      connectionId: 'conn',
      providerKey: 'rest',
      providerVersion: '1',
      connectorVersion: '1.0.0',
      mappingVersion: 1,
      receivedAt: at,
      event: {
        providerEntityType: 'traffic_by_source',
        providerEntityId: '2026-11-01:organic',
        eventType: 'snapshot',
        occurredAt: at,
        payload,
      },
    })
    const [normalized] = await connector.normalize({ envelope, payload })
    expect(normalized?.canonicalType).toBe('marketing_performance')
    expect(normalized?.attributes).toMatchObject({
      sessions: 138,
      activeUsers: 91,
      views: 201,
      adAccountId: '113697362',
      utm: { source: 'organic' },
    })
    expect(normalized?.attributes).not.toHaveProperty('campaignId')
    expect(normalized?.attributes).not.toHaveProperty('spend')
  })

  it('rejects campaign-free traffic with negative or fractional visit counters', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://api-metrika.yandex.net/stat/v1',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'traffic_by_source',
          entityType: 'marketing_performance',
          path: '/data',
          idPath: 'dimensions[0].name',
          createdAtPath: 'dimensions[0].name',
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const connector = createRestConnector({ config: parsed.value })
    for (const invalid of [-1, 1.5]) {
      const occurredAt = '2026-11-01T00:00:00.000Z'
      const payload = { sessions: invalid }
      const envelope = createRawEnvelope({
        id: `bad_traffic_${invalid}`,
        workspaceId: 'ws',
        connectionId: 'conn',
        providerKey: 'rest',
        providerVersion: '1',
        connectorVersion: '1.0.0',
        mappingVersion: 1,
        receivedAt: occurredAt,
        event: {
          providerEntityType: 'traffic_by_source',
          providerEntityId: `2026-11-01:${invalid}`,
          eventType: 'snapshot',
          occurredAt,
          payload,
        },
      })
      await expect(connector.normalize({ envelope, payload })).rejects.toMatchObject({
        code: 'MAPPING_INVALID',
      })
    }
  })

  it('fetches and preserves actual daily traffic-source statistics through REST scan and normalization', async () => {
    const parsed = parseRestConfig({
      template: 'yandex_metrica',
      baseUrl: 'https://api-metrika.yandex.net/stat/v1',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'traffic_by_source',
          entityType: 'marketing_performance',
          path: '/data',
          query: {
            ids: '113697362',
            metrics: 'ym:s:visits,ym:s:users,ym:s:pageviews',
            dimensions: 'ym:s:date,ym:s:lastTrafficSource',
            date2: 'today',
          },
          updatedSinceParam: 'date1',
          dateFormat: 'date',
          maxLookbackDays: 365,
          responseRoot: 'data',
          pagination: {
            kind: 'offset',
            offsetParam: 'offset',
            limitParam: 'limit',
            firstOffset: 1,
          },
          pageSize: 200,
          idPath: 'dimensions[0].name',
          idSuffixPaths: ['dimensions[1].id'],
          createdAtPath: 'dimensions[0].name',
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const requested: URL[] = []
    const connector = createRestConnector({
      config: parsed.value,
      defaultFieldMaps: {
        traffic_by_source: {
          sessions: { path: 'metrics[0]' },
          activeUsers: { path: 'metrics[1]' },
          views: { path: 'metrics[2]' },
          adAccountId: { fixed: '113697362' },
          utm: { source: { path: 'dimensions[1].id' } },
        },
      },
      transport: async (request) => {
        requested.push(request.url)
        return {
          status: 200,
          headers: {},
          bytes: 256,
          durationMs: 1,
          body: {
            data: [
              {
                dimensions: [
                  { name: '2026-11-07' },
                  { id: 'organic', name: 'Traffic from search engines' },
                ],
                metrics: [138, 91, 201],
              },
            ],
            total_rows: 1,
          },
        }
      },
    })
    const ctx = {
      workspaceId: 'ws',
      connectionId: 'conn',
      credentials: { token: 'local-fixture' },
      config: {},
      historyFrom: '2026-10-01T00:00:00.000Z',
      now: () => new Date('2026-11-08T12:00:00.000Z'),
      logger: { info() {}, warn() {}, error() {} },
    }
    const batch = await connector.runIncrementalSync(ctx, null)
    expect(batch.events).toHaveLength(1)
    expect(requested[0]?.searchParams.get('ids')).toBe('113697362')
    expect(requested[0]?.searchParams.get('metrics')).toBe('ym:s:visits,ym:s:users,ym:s:pageviews')
    expect(requested[0]?.searchParams.get('date1')).toBe('2026-10-01')
    const event = batch.events[0]!
    expect(event.providerEntityId).toBe('2026-11-07:organic')
    expect(event.payload).toMatchObject({
      sessions: 138,
      active_users: 91,
      views: 201,
      ad_account_id: '113697362',
      utm_source: 'organic',
    })
    const envelope = createRawEnvelope({
      id: 'metrica_scan',
      workspaceId: ctx.workspaceId,
      connectionId: ctx.connectionId,
      providerKey: 'rest',
      providerVersion: '1',
      connectorVersion: '1.0.0',
      mappingVersion: 0,
      receivedAt: '2026-11-08T12:00:00.000Z',
      event,
    })
    const [normalized] = await connector.normalize({ envelope, payload: event.payload })
    expect(normalized).toMatchObject({
      canonicalType: 'marketing_performance',
      attributes: {
        sessions: 138,
        activeUsers: 91,
        views: 201,
        adAccountId: '113697362',
        utm: { source: 'organic' },
      },
    })
    expect(normalized?.attributes).not.toHaveProperty('campaignId')
    expect(normalized?.attributes).not.toHaveProperty('spend')
  })
})
