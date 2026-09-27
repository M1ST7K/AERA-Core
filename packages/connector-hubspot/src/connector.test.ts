import { describe, expect, it } from 'vitest'
import {
  createRawEnvelope,
  type ConnectorContext,
  type ConnectorCredentials,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describeConnectorContract, type ContractHarness } from '@aera/connector-testkit'
import { createHubSpotConnector, HUBSPOT_CONNECTOR_KEY, HUBSPOT_REQUIRED_SCOPES } from './connector'
import {
  HUBSPOT_API_VERSION,
  HUBSPOT_OAUTH_VERSION,
  type HubSpotFetch,
  type HubSpotObjectType,
  type HubSpotRecord,
} from './client'

const HISTORY_FROM = '2026-01-01T00:00:00.000Z'

type Failure = 'rate_limit' | 'transient' | null

class FakeHubSpotApi {
  readonly requests: Array<{ url: string; init?: RequestInit }> = []
  private records: Record<HubSpotObjectType, HubSpotRecord[]> = { contacts: [], deals: [] }
  private seeded = false
  failure: Failure = null
  now = new Date('2026-09-27T18:00:00.000Z')

  seed() {
    if (this.seeded) return
    this.seeded = true
    for (let index = 0; index < 3; index += 1) {
      const updatedAt = new Date(Date.parse(HISTORY_FROM) + (index + 1) * 60_000).toISOString()
      this.records.contacts.push({
        id: `contact-${index + 1}`,
        createdAt: updatedAt,
        updatedAt,
        properties: { hs_lastmodifieddate: updatedAt },
      })
      this.records.deals.push({
        id: `deal-${index + 1}`,
        createdAt: updatedAt,
        updatedAt,
        properties: {
          dealstage: index === 2 ? 'closedwon' : 'appointmentscheduled',
          amount: String((index + 1) * 100),
          deal_currency_code: 'USD',
          hs_lastmodifieddate: updatedAt,
        },
      })
    }
  }

  mutate(): string {
    this.now = new Date(this.now.getTime() + 1_000)
    const id = `deal-${this.records.deals.length + 1}`
    const updatedAt = this.now.toISOString()
    this.records.deals.push({
      id,
      createdAt: updatedAt,
      updatedAt,
      properties: {
        dealstage: 'qualifiedtobuy',
        amount: '125.50',
        deal_currency_code: 'USD',
        hs_lastmodifieddate: updatedAt,
      },
    })
    return id
  }

  deleteOne(): string {
    const target = this.records.deals[0]!
    target.archived = true
    target.updatedAt = new Date(this.now.getTime() + 1_000).toISOString()
    target.properties.hs_lastmodifieddate = target.updatedAt
    this.now = new Date(target.updatedAt)
    return target.id
  }

  readonly fetch: HubSpotFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    this.requests.push({ url, ...(init ? { init } : {}) })
    if (this.failure === 'rate_limit') {
      this.failure = null
      return new Response(JSON.stringify({ status: 'error' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '2' },
      })
    }
    if (this.failure === 'transient') {
      this.failure = null
      return new Response(JSON.stringify({ status: 'error' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/account-info/v3/details')) {
      return Response.json({
        portalId: 424242,
        accountType: 'STANDARD',
        timeZone: 'Europe/Helsinki',
        companyCurrency: 'USD',
      })
    }

    const match = url.match(/\/crm\/objects\/[^/]+\/(contacts|deals)\/search$/)
    if (!match) return Response.json({ status: 'error' }, { status: 404 })
    const objectType = match[1] as HubSpotObjectType
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      after?: string
      filterGroups?: Array<{
        filters?: Array<{ propertyName?: string; operator?: string; value?: string }>
      }>
    }
    const filters = body.filterGroups?.[0]?.filters ?? []
    const since = Number(filters.find((f) => f.operator === 'GTE')?.value ?? 0)
    const until = Number(filters.find((f) => f.operator === 'LTE')?.value ?? this.now.getTime())
    const start = Number(body.after ?? 0)
    const matching = this.records[objectType]
      .filter((record) => {
        const at = Date.parse(record.updatedAt)
        return at >= since && at <= until
      })
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    const results = matching.slice(start, start + 2)
    const next = start + results.length < matching.length ? String(start + results.length) : null
    return Response.json({
      results,
      ...(next ? { paging: { next: { after: next } } } : {}),
    })
  }
}

function context(api: FakeHubSpotApi, credentials: ConnectorCredentials): ConnectorContext {
  return {
    workspaceId: 'ws-hubspot',
    connectionId: 'conn-hubspot',
    credentials,
    config: { accountCurrency: 'USD' },
    historyFrom: HISTORY_FROM,
    now: () => new Date(api.now),
    logger: { info() {}, warn() {}, error() {} },
  }
}

async function harness(): Promise<ContractHarness> {
  const api = new FakeHubSpotApi()
  const connector = createHubSpotConnector({ fetchFn: api.fetch })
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
    samples: {
      unknownState: {
        providerEntityType: 'deal',
        providerEntityId: 'unknown-stage',
        eventType: 'updated',
        occurredAt: api.now.toISOString(),
        payload: {
          status: 'future-stage',
          dealstage: 'future-stage',
          amount: '10.00',
          deal_currency_code: 'USD',
        },
      },
      missingOptional: {
        providerEntityType: 'contact',
        providerEntityId: 'minimal-contact',
        eventType: 'updated',
        occurredAt: api.now.toISOString(),
        payload: {},
      },
      withMoney: {
        providerEntityType: 'deal',
        providerEntityId: 'money-deal',
        eventType: 'updated',
        occurredAt: api.now.toISOString(),
        payload: { dealstage: 'closedwon', amount: '125.50', deal_currency_code: 'USD' },
      },
    },
  }
}

describeConnectorContract('HubSpot CRM', harness)

describe('HubSpot provider contract', () => {
  it('pins CRM reads to the current GA date-based API and requests only minimized fields', async () => {
    const api = new FakeHubSpotApi()
    api.seed()
    const connector = createHubSpotConnector({ fetchFn: api.fetch })
    const ctx = context(api, { accessToken: 'valid-token' })
    await connector.runIncrementalSync(ctx, null)

    const searchRequests = api.requests.filter((request) => request.url.includes('/search'))
    expect(searchRequests).toHaveLength(2)
    expect(
      searchRequests.every((request) => request.url.includes(`/${HUBSPOT_API_VERSION}/`)),
    ).toBe(true)
    const contacts = searchRequests.find((request) => request.url.includes('/contacts/search'))!
    const contactsBody = JSON.parse(String(contacts.init?.body)) as { properties: string[] }
    expect(contactsBody.properties).toEqual(['hs_lastmodifieddate'])
    expect(JSON.stringify(contactsBody)).not.toMatch(/email|firstname|lastname|phone/i)
  })

  it('normalizes deal major units using the deal currency without inventing a currency', async () => {
    const api = new FakeHubSpotApi()
    const connector = createHubSpotConnector({ fetchFn: api.fetch })
    const ctx = context(api, { accessToken: 'valid-token' })
    const event: RawConnectorEvent = {
      providerEntityType: 'deal',
      providerEntityId: 'deal-amount',
      eventType: 'updated',
      occurredAt: api.now.toISOString(),
      payload: { dealstage: 'closedwon', amount: '125.50', deal_currency_code: 'USD' },
    }
    const raw = createRawEnvelope({
      id: 'raw-1',
      workspaceId: ctx.workspaceId,
      connectionId: ctx.connectionId,
      providerKey: HUBSPOT_CONNECTOR_KEY,
      providerVersion: HUBSPOT_API_VERSION,
      connectorVersion: connector.version,
      mappingVersion: null,
      event,
      receivedAt: api.now.toISOString(),
    })
    const [normalized] = await connector.normalize({ envelope: raw, payload: event.payload })
    expect(normalized?.canonicalType).toBe('opportunity')
    if (normalized?.canonicalType === 'opportunity') {
      expect(normalized.attributes.expectedValue).toEqual({ amountMinor: 12550, currency: 'USD' })
    }

    const withoutCurrency = await connector.normalize({
      envelope: raw,
      payload: { dealstage: 'closedwon', amount: '125.50' },
    })
    expect(withoutCurrency[0]?.canonicalType).toBe('opportunity')
    if (withoutCurrency[0]?.canonicalType === 'opportunity')
      expect(withoutCurrency[0].attributes.expectedValue).toBeUndefined()
  })

  it('builds a state-bound install URL and exchanges an authorization code server-side', async () => {
    const api = new FakeHubSpotApi()
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn: HubSpotFetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      requests.push({ url, ...(init ? { init } : {}) })
      if (url.endsWith(`/oauth/${HUBSPOT_OAUTH_VERSION}/token`))
        return Response.json({
          access_token: 'access-secret',
          refresh_token: 'refresh-secret',
          expires_in: 1800,
          scopes: [...HUBSPOT_REQUIRED_SCOPES],
        })
      if (url.endsWith('/account-info/v3/details'))
        return Response.json({ portalId: 424242, companyCurrency: 'usd' })
      return Response.json({ status: 'error' }, { status: 404 })
    }
    const connector = createHubSpotConnector({
      fetchFn,
      oauth: { clientId: 'client-id', clientSecret: 'client-secret' },
    })
    const redirectUri = 'https://api.example/v1/integrations/oauth/hubspot/callback'
    const authorizationUrl = new URL(
      connector.getAuthorizationUrl!({ redirectUri, state: 'opaque-state' }),
    )
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
      'https://app.hubspot.com/oauth/authorize',
    )
    expect(authorizationUrl.searchParams.get('client_id')).toBe('client-id')
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(redirectUri)
    expect(authorizationUrl.searchParams.get('state')).toBe('opaque-state')
    expect(authorizationUrl.searchParams.get('scope')?.split(' ').sort()).toEqual(
      [...HUBSPOT_REQUIRED_SCOPES].sort(),
    )

    const grant = await connector.exchangeAuthorizationCode!({
      code: 'one-time-code',
      redirectUri,
      now: () => new Date(api.now),
    })
    const tokenRequest = requests[0]!
    expect(tokenRequest.url).toBe(`https://api.hubapi.com/oauth/${HUBSPOT_OAUTH_VERSION}/token`)
    expect(tokenRequest.url).not.toMatch(/client-secret|one-time-code/)
    const body = new URLSearchParams(String(tokenRequest.init?.body))
    expect(body.get('grant_type')).toBe('authorization_code')
    expect(body.get('client_secret')).toBe('client-secret')
    expect(body.get('code')).toBe('one-time-code')
    expect(grant).toMatchObject({
      credentials: { accessToken: 'access-secret', refreshToken: 'refresh-secret' },
      expiresAt: '2026-09-27T18:30:00.000Z',
      grantedScopes: HUBSPOT_REQUIRED_SCOPES,
      accountDescriptor: 'HubSpot 424242',
      config: { hubId: 424242, accountCurrency: 'USD' },
    })
  })

  it('refreshes OAuth tokens through the date-versioned endpoint and never puts secrets in the URL', async () => {
    const api = new FakeHubSpotApi()
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn: HubSpotFetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      requests.push({ url, ...(init ? { init } : {}) })
      return Response.json({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        expires_in: 1800,
        scopes: ['oauth', 'crm.objects.contacts.read', 'crm.objects.deals.read'],
      })
    }
    const connector = createHubSpotConnector({
      fetchFn,
      oauth: { clientId: 'client-id', clientSecret: 'client-secret' },
    })
    const result = await connector.refreshCredentials!(
      context(api, { accessToken: 'old-access', refreshToken: 'old-refresh' }),
    )

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(`https://api.hubapi.com/oauth/${HUBSPOT_OAUTH_VERSION}/token`)
    expect(requests[0]!.url).not.toMatch(/client-secret|old-refresh/)
    const body = new URLSearchParams(String(requests[0]!.init?.body))
    expect(body.get('grant_type')).toBe('refresh_token')
    expect(body.get('client_id')).toBe('client-id')
    expect(body.get('client_secret')).toBe('client-secret')
    expect(body.get('refresh_token')).toBe('old-refresh')
    expect(result.credentials).toEqual({
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
    })
    expect(result.expiresAt).toBe('2026-09-27T18:30:00.000Z')
  })

  it('maps an invalid refresh grant to reconnect-required auth failure', async () => {
    const api = new FakeHubSpotApi()
    const connector = createHubSpotConnector({
      fetchFn: async () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
      oauth: { clientId: 'client-id', clientSecret: 'client-secret' },
    })
    await expect(
      connector.refreshCredentials!(
        context(api, { accessToken: 'old-access', refreshToken: 'revoked-refresh' }),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_REVOKED', retryable: false })
  })
})
