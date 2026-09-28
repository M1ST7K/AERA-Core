import { describe, expect, it } from 'vitest'
import {
  createRawEnvelope,
  type ConnectorContext,
  type ConnectorCredentials,
} from '@aera/connector-sdk'
import { describeConnectorContract, type ContractHarness } from '@aera/connector-testkit'
import { createYandexDirectConnector, YANDEX_DIRECT_CONNECTOR_KEY } from './connector'
import {
  YANDEX_DIRECT_API_VERSION,
  YANDEX_DIRECT_SCOPE,
  YANDEX_OAUTH_AUTHORIZE_URL,
  parseYandexReportTsv,
  type YandexDirectFetch,
} from './client'

const HISTORY_FROM = '2026-09-20T00:00:00.000Z'

type FakeRow = {
  Date: string
  CampaignId: string
  AdNetworkType: string
  Cost: string
  Clicks: string
  Impressions: string
  Conversions: string
  Revenue: string
}

type Failure = 'rate_limit' | 'transient' | 'queued' | null

class FakeYandexDirectApi {
  readonly requests: Array<{ url: string; init?: RequestInit }> = []
  private rows: FakeRow[] = []
  private seeded = false
  failure: Failure = null
  now = new Date('2026-09-27T18:00:00.000Z')

  seed() {
    if (this.seeded) return
    this.seeded = true
    this.rows.push(
      {
        Date: '2026-09-25',
        CampaignId: '1001',
        AdNetworkType: 'SEARCH',
        Cost: '100.00',
        Clicks: '10',
        Impressions: '1000',
        Conversions: '2',
        Revenue: '250.00',
      },
      {
        Date: '2026-09-26',
        CampaignId: '1002',
        AdNetworkType: 'AD_NETWORK',
        Cost: '200.50',
        Clicks: '20',
        Impressions: '2000',
        Conversions: '3',
        Revenue: '400.00',
      },
      {
        Date: '2026-09-27',
        CampaignId: '1003',
        AdNetworkType: 'SEARCH',
        Cost: '50.25',
        Clicks: '5',
        Impressions: '500',
        Conversions: '1',
        Revenue: '--',
      },
    )
  }

  mutate(): string {
    this.now = new Date('2026-09-28T18:00:00.000Z')
    const row: FakeRow = {
      Date: '2026-09-28',
      CampaignId: String(1000 + this.rows.length + 1),
      AdNetworkType: 'SEARCH',
      Cost: '75.00',
      Clicks: '8',
      Impressions: '800',
      Conversions: '1',
      Revenue: '120.00',
    }
    this.rows.push(row)
    return [row.Date, row.CampaignId, row.AdNetworkType].join(':')
  }

  deleteOne(): string {
    const row = this.rows[0]!
    return [row.Date, row.CampaignId, row.AdNetworkType].join(':')
  }

  private tsv(rows: FakeRow[]): string {
    const fields: Array<keyof FakeRow> = [
      'Date',
      'CampaignId',
      'AdNetworkType',
      'Cost',
      'Clicks',
      'Impressions',
      'Conversions',
      'Revenue',
    ]
    return [
      fields.join('\t'),
      ...rows.map((row) => fields.map((field) => row[field]).join('\t')),
    ].join('\n')
  }

  readonly fetch: YandexDirectFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    this.requests.push({ url, ...(init ? { init } : {}) })

    if (url.endsWith('/token')) {
      const body = new URLSearchParams(String(init?.body ?? ''))
      if (body.get('grant_type') === 'refresh_token') {
        return Response.json({
          access_token: 'rotated-access',
          refresh_token: 'rotated-refresh',
          expires_in: 3600,
          scope: YANDEX_DIRECT_SCOPE,
        })
      }
      return Response.json({
        access_token: 'oauth-access',
        refresh_token: 'oauth-refresh',
        expires_in: 3600,
        scope: YANDEX_DIRECT_SCOPE,
      })
    }

    if (this.failure === 'rate_limit') {
      this.failure = null
      return Response.json(
        { error: { error_code: 506, error_string: 'limit' } },
        { status: 429, headers: { 'retry-after': '3' } },
      )
    }
    if (this.failure === 'transient') {
      this.failure = null
      return Response.json(
        { error: { error_code: 1000, error_string: 'temporary' } },
        { status: 503 },
      )
    }
    if (this.failure === 'queued' && url.endsWith('/reports')) {
      this.failure = null
      return new Response('', { status: 201, headers: { retryIn: '7', RequestId: 'queued-1' } })
    }

    if (url.endsWith('/clients')) {
      return Response.json({
        result: {
          Clients: [
            {
              ClientId: 424242,
              Login: 'aera-advertiser',
              Currency: 'RUB',
              Type: 'CLIENT',
            },
          ],
        },
      })
    }

    if (url.endsWith('/reports')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        params?: {
          SelectionCriteria?: { DateFrom?: string; DateTo?: string }
          Page?: { Limit?: number; Offset?: number }
        }
      }
      const dateFrom = body.params?.SelectionCriteria?.DateFrom ?? '0000-00-00'
      const dateTo = body.params?.SelectionCriteria?.DateTo ?? '9999-99-99'
      const offset = body.params?.Page?.Offset ?? 0
      const limit = body.params?.Page?.Limit ?? 1000
      const rows = this.rows
        .filter((row) => row.Date >= dateFrom && row.Date <= dateTo)
        .sort((a, b) =>
          [a.Date, a.CampaignId, a.AdNetworkType]
            .join('|')
            .localeCompare([b.Date, b.CampaignId, b.AdNetworkType].join('|')),
        )
        .slice(offset, offset + limit)
      return new Response(this.tsv(rows), {
        status: 200,
        headers: {
          'content-type': 'text/tab-separated-values; charset=utf-8',
          RequestId: 'report-1',
        },
      })
    }

    return Response.json({ error: { error_code: 8000 } }, { status: 400 })
  }
}

function context(
  api: FakeYandexDirectApi,
  credentials: ConnectorCredentials,
  config: Record<string, unknown> = {},
): ConnectorContext {
  return {
    workspaceId: 'ws-yandex',
    connectionId: 'conn-yandex',
    credentials,
    config: { accountCurrency: 'RUB', accountLogin: 'aera-advertiser', ...config },
    historyFrom: HISTORY_FROM,
    now: () => new Date(api.now),
    logger: { info() {}, warn() {}, error() {} },
  }
}

async function harness(): Promise<ContractHarness> {
  const api = new FakeYandexDirectApi()
  const connector = createYandexDirectConnector({ fetchFn: api.fetch, pageSize: 2 })
  const valid = context(api, { accessToken: 'valid-token' })
  return {
    connector,
    contexts: {
      valid,
      invalid: context(api, { accessToken: 'invalid-token', status: 'invalid' }),
      expired: context(api, { accessToken: 'expired-token', status: 'expired' }),
      revoked: context(api, { accessToken: 'revoked-token', status: 'revoked' }),
    },
    async seed() {
      api.seed()
    },
    async mutate() {
      return api.mutate()
    },
    async mutateSilently() {
      return api.mutate()
    },
    async deleteOne() {
      return api.deleteOne()
    },
    injectRateLimit() {
      api.failure = 'rate_limit'
    },
    injectTransientFailure() {
      api.failure = 'transient'
    },
    snapshotReconciliation: true,
    samples: {
      unknownState: {
        providerEntityType: 'campaign_performance',
        providerEntityId: '2026-09-27:future:SEARCH',
        eventType: 'updated',
        occurredAt: '2026-09-27T00:00:00.000Z',
        payload: {
          campaignId: 'future',
          network: 'SEARCH',
          cost: '10.00',
          clicks: '1',
          impressions: '10',
          conversions: '0',
          revenue: '--',
          currency: 'RUB',
          status: 'future-state',
        },
      },
      missingOptional: {
        providerEntityType: 'campaign_performance',
        providerEntityId: '2026-09-27:minimal:SEARCH',
        eventType: 'updated',
        occurredAt: '2026-09-27T00:00:00.000Z',
        payload: {
          campaignId: 'minimal',
          network: 'SEARCH',
          cost: '0.00',
          clicks: '0',
          impressions: '0',
          conversions: '0',
          currency: 'RUB',
        },
      },
      withMoney: {
        providerEntityType: 'campaign_performance',
        providerEntityId: '2026-09-27:money:SEARCH',
        eventType: 'updated',
        occurredAt: '2026-09-27T00:00:00.000Z',
        payload: {
          campaignId: 'money',
          network: 'SEARCH',
          cost: '125.50',
          clicks: '5',
          impressions: '100',
          conversions: '2',
          revenue: '300.00',
          currency: 'RUB',
        },
      },
    },
  }
}

describeConnectorContract('Yandex Direct', harness)

describe('Yandex Direct provider contract', () => {
  it('parses the documented TSV report shape and rejects schema drift', () => {
    expect(
      parseYandexReportTsv(
        [
          'Date\tCampaignId\tAdNetworkType\tCost\tClicks\tImpressions\tConversions\tRevenue',
          '2026-09-27\t42\tSEARCH\t125.50\t5\t100\t2\t300.00',
        ].join('\n'),
      ),
    ).toEqual([
      {
        Date: '2026-09-27',
        CampaignId: '42',
        AdNetworkType: 'SEARCH',
        Cost: '125.50',
        Clicks: '5',
        Impressions: '100',
        Conversions: '2',
        Revenue: '300.00',
      },
    ])
    expect(() => parseYandexReportTsv('Date\tCost\n2026-09-27\t1')).toThrowError()
  })

  it('requests v501 reports with explicit money units and normalizes spend separately from conversion value', async () => {
    const api = new FakeYandexDirectApi()
    api.seed()
    const connector = createYandexDirectConnector({ fetchFn: api.fetch, pageSize: 2 })
    const ctx = context(api, { accessToken: 'valid-token' })
    const batch = await connector.runIncrementalSync(ctx, null)
    expect(batch.events).toHaveLength(2)

    const report = api.requests.find((request) => request.url.endsWith('/reports'))!
    expect(report.url).toContain('/json/' + YANDEX_DIRECT_API_VERSION + '/reports')
    const headers = new Headers(report.init?.headers)
    expect(headers.get('authorization')).toBe('Bearer valid-token')
    expect(headers.get('returnMoneyInMicros')).toBe('false')
    expect(headers.get('processingMode')).toBe('auto')
    expect(headers.get('skipReportHeader')).toBe('true')
    expect(headers.get('skipReportSummary')).toBe('true')
    const body = JSON.parse(String(report.init?.body)) as {
      params: {
        FieldNames: string[]
        ReportType: string
        DateRangeType: string
        Page: { Limit: number; Offset: number }
      }
    }
    expect(body.params.FieldNames).toEqual([
      'Date',
      'CampaignId',
      'AdNetworkType',
      'Cost',
      'Clicks',
      'Impressions',
      'Conversions',
      'Revenue',
    ])
    expect(body.params.ReportType).toBe('CUSTOM_REPORT')
    expect(body.params.DateRangeType).toBe('CUSTOM_DATE')
    expect(body.params.Page).toEqual({ Limit: 2, Offset: 0 })

    const event = batch.events[0]!
    const raw = createRawEnvelope({
      id: 'raw-yandex',
      workspaceId: ctx.workspaceId,
      connectionId: ctx.connectionId,
      providerKey: connector.key,
      providerVersion: connector.version,
      connectorVersion: connector.version,
      mappingVersion: null,
      event,
      receivedAt: api.now.toISOString(),
    })
    const [normalized] = await connector.normalize({ envelope: raw, payload: event.payload })
    expect(normalized?.canonicalType).toBe('ad_performance')
    if (normalized?.canonicalType === 'ad_performance') {
      expect(normalized.attributes.spend).toEqual({ amountMinor: 10000, currency: 'RUB' })
      expect(normalized.attributes.conversionValue).toEqual({
        amountMinor: 25000,
        currency: 'RUB',
      })
      expect(normalized.attributes.clicks).toBe(10)
      expect(normalized.attributes.impressions).toBe(1000)
      expect(normalized.attributes.conversions).toBe(2)
    }
  })

  it('uses a bounded rolling snapshot window so late report changes remain observable', async () => {
    const api = new FakeYandexDirectApi()
    api.seed()
    const connector = createYandexDirectConnector({ fetchFn: api.fetch, pageSize: 10 })
    const ctx = context(api, { accessToken: 'valid-token' })
    const first = await connector.runIncrementalSync(ctx, null)
    expect(first.hasMore).toBe(false)
    expect(first.nextCursor).toContain('"kind":"checkpoint"')
    expect(first.nextCursor).toContain('"since":"2026-09-21"')
    const repeat = await connector.runIncrementalSync(ctx, first.nextCursor)
    expect(repeat.events.map((event) => event.providerVersion)).toEqual(
      first.events.map((event) => event.providerVersion),
    )
  })

  it('turns offline report queue responses into a provider-directed retry', async () => {
    const api = new FakeYandexDirectApi()
    api.seed()
    api.failure = 'queued'
    const connector = createYandexDirectConnector({ fetchFn: api.fetch })
    const error = await connector
      .runIncrementalSync(context(api, { accessToken: 'valid-token' }), null)
      .then(
        () => undefined,
        (caught: unknown) => caught,
      )
    expect(error).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfterSeconds: 7,
    })
  })

  it('builds the Yandex OAuth code flow, keeps secrets out of URLs, and refreshes tokens', async () => {
    const api = new FakeYandexDirectApi()
    const connector = createYandexDirectConnector({
      fetchFn: api.fetch,
      oauth: { clientId: 'client-id', clientSecret: 'client-secret' },
    })
    const redirectUri = 'https://api.example/v1/integrations/oauth/yandex_direct/callback'
    const authorizationUrl = new URL(
      connector.getAuthorizationUrl!({ redirectUri, state: 'opaque-state' }),
    )
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(YANDEX_OAUTH_AUTHORIZE_URL)
    expect(authorizationUrl.searchParams.get('response_type')).toBe('code')
    expect(authorizationUrl.searchParams.get('client_id')).toBe('client-id')
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(redirectUri)
    expect(authorizationUrl.searchParams.get('scope')).toBe(YANDEX_DIRECT_SCOPE)
    expect(authorizationUrl.searchParams.get('state')).toBe('opaque-state')
    expect(authorizationUrl.toString()).not.toContain('client-secret')

    const grant = await connector.exchangeAuthorizationCode!({
      code: 'one-time-code',
      redirectUri,
      now: () => new Date(api.now),
    })
    expect(grant).toMatchObject({
      credentials: { accessToken: 'oauth-access', refreshToken: 'oauth-refresh' },
      expiresAt: '2026-09-27T19:00:00.000Z',
      grantedScopes: [YANDEX_DIRECT_SCOPE],
      accountDescriptor: 'Yandex Direct aera-advertiser',
      config: {
        directClientId: 424242,
        accountCurrency: 'RUB',
        accountLogin: 'aera-advertiser',
      },
    })
    const tokenRequest = api.requests.find((request) => request.url.endsWith('/token'))!
    expect(tokenRequest.url).not.toMatch(/client-secret|one-time-code/)
    const tokenBody = new URLSearchParams(String(tokenRequest.init?.body))
    expect(tokenBody.get('client_secret')).toBe('client-secret')
    expect(tokenBody.get('code')).toBe('one-time-code')

    const refreshed = await connector.refreshCredentials!(
      context(api, { accessToken: 'old-access', refreshToken: 'old-refresh' }),
    )
    expect(refreshed).toMatchObject({
      credentials: { accessToken: 'rotated-access', refreshToken: 'rotated-refresh' },
      expiresAt: '2026-09-27T19:00:00.000Z',
      grantedScopes: [YANDEX_DIRECT_SCOPE],
    })
  })

  it('does not activate an agency token until an advertiser account can be selected', async () => {
    const fetchFn: YandexDirectFetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/token'))
        return Response.json({
          access_token: 'agency-access',
          refresh_token: 'agency-refresh',
          expires_in: 3600,
          scope: YANDEX_DIRECT_SCOPE,
        })
      if (url.endsWith('/clients'))
        return Response.json({
          result: { Clients: [{ ClientId: 7, Login: 'agency-login', Type: 'AGENCY' }] },
        })
      return Response.json({ error: { error_code: 8000 } }, { status: 400 })
    }
    const connector = createYandexDirectConnector({
      fetchFn,
      oauth: { clientId: 'client-id', clientSecret: 'client-secret' },
    })
    await expect(
      connector.exchangeAuthorizationCode!({
        code: 'agency-code',
        redirectUri: 'https://api.example/callback',
        now: () => new Date('2026-09-27T18:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', retryable: false })
  })

  it('rejects negative provider values instead of corrupting advertising metrics', async () => {
    const api = new FakeYandexDirectApi()
    const connector = createYandexDirectConnector({ fetchFn: api.fetch })
    const raw = createRawEnvelope({
      id: 'raw-yandex-negative',
      workspaceId: 'ws-yandex',
      connectionId: 'conn-yandex',
      providerKey: connector.key,
      providerVersion: connector.version,
      connectorVersion: connector.version,
      mappingVersion: null,
      event: {
        providerEntityType: 'campaign_performance',
        providerEntityId: '2026-09-27:negative:SEARCH',
        eventType: 'snapshot',
        occurredAt: '2026-09-27T00:00:00.000Z',
        payload: {},
      },
      receivedAt: api.now.toISOString(),
    })

    await expect(
      connector.normalize({
        envelope: raw,
        payload: {
          campaignId: 'negative',
          network: 'SEARCH',
          cost: '-1.00',
          clicks: '1',
          impressions: '10',
          conversions: '0',
          currency: 'RUB',
        },
      }),
    ).rejects.toMatchObject({ code: 'NORMALIZATION_FAILED', retryable: false })
  })

  it('pins the provider key used by persisted connections', () => {
    expect(YANDEX_DIRECT_CONNECTOR_KEY).toBe('yandex_direct')
  })
})
