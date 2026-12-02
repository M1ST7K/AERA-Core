import { describe, expect, it, vi } from 'vitest'
import {
  AccountIdentityVerificationError,
  catalogDatasetIdentity,
  sameCatalogDatasetScopes,
  hasActiveLegacySourceDuplicate,
  verifiedRemoteAccountIdentity,
  reconnectMatchesAccount,
} from './source-account-identity'
import type { RestConfig, RestTransport } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'

function config(
  template: string,
  baseUrl: string,
  path: string,
  extras: Record<string, unknown> = {},
): RestConfig {
  return {
    template,
    baseUrl,
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'records',
        path,
        entityType: 'order',
        query: {},
        pagination: { kind: 'none' },
        responseRoot: '',
        idPath: 'id',
        pageSize: 100,
      },
    ],
    staticHeaders: {},
    timezone: 'UTC',
    ...extras,
  } as unknown as RestConfig
}

describe('catalog dataset identities', () => {
  it('preserves distinct nested datasets on shared API hosts', () => {
    expect(
      catalogDatasetIdentity(config('airtable', 'https://api.airtable.com/v0', '/appAAAA/tblAAAA')),
    ).not.toBe(
      catalogDatasetIdentity(config('airtable', 'https://api.airtable.com/v0', '/appAAAA/tblBBBB')),
    )
    expect(
      catalogDatasetIdentity(
        config(
          'google-analytics',
          'https://analyticsdata.googleapis.com/v1beta',
          '/properties/123:runReport',
        ),
      ),
    ).toBe('catalog:google-analytics:123')
    expect(
      catalogDatasetIdentity(
        config(
          'google-ads',
          'https://googleads.googleapis.com/v25',
          '/customers/1234567890/googleAds:search',
        ),
      ),
    ).toBe('catalog:google-ads:1234567890')
    expect(
      catalogDatasetIdentity(
        config('meta-ads', 'https://graph.facebook.com/v25', '/act_123/insights'),
      ),
    ).toBe('catalog:meta-ads:123')
  })
  it('never folds case-sensitive provider dataset identifiers or malformed Mailchimp list scopes', () => {
    expect(
      catalogDatasetIdentity(config('airtable', 'https://api.airtable.com/v0', '/appAbc/tblXYz')),
    ).not.toBe(
      catalogDatasetIdentity(config('airtable', 'https://api.airtable.com/v0', '/appABC/tblXYZ')),
    )
    expect(
      catalogDatasetIdentity(config('airtable', 'https://evil.test/v0', '/appAbc/tblXYz')),
    ).toBeUndefined()
    expect(
      catalogDatasetIdentity(config('mailchimp', 'https://us6.api.mailchimp.com/3.0', '/invalid')),
    ).toBeUndefined()
  })
  it('scopes merchant tenants and additional providers without trusting shared hosts', () => {
    expect(
      catalogDatasetIdentity(
        config('shopify', 'https://ACME.myshopify.com/admin/api/2026-10', '/graphql.json'),
      ),
    ).toBe('catalog:shopify:acme.myshopify.com')
    expect(
      catalogDatasetIdentity(config('retailcrm', 'https://team.retailcrm.ru/api/v5', '/orders')),
    ).toBe('catalog:retailcrm:team.retailcrm.ru')
    expect(
      catalogDatasetIdentity(
        config('bigcommerce', 'https://api.bigcommerce.com/stores/hashAAA', '/orders'),
      ),
    ).toBe('catalog:bigcommerce:hashAAA')
    expect(
      catalogDatasetIdentity(
        config(
          'yandex_market',
          'https://api.partner.market.yandex.ru',
          '/v1/businesses/123/orders',
        ),
      ),
    ).toBe('catalog:yandex_market:123')
    expect(
      catalogDatasetIdentity(
        config('tbank', 'https://business.tbank.ru/openapi', '/api/v1/statement', {
          resources: [
            {
              key: 'records',
              path: '/api/v1/statement',
              query: { accountNumber: '40817810000001234567' },
            },
          ],
        }),
      ),
    ).toBe('catalog:tbank:40817810000001234567')
    expect(
      catalogDatasetIdentity(config('hubspot', 'https://api.hubapi.com', '/deals')),
    ).toBeUndefined()
    expect(
      catalogDatasetIdentity(
        config('moysklad', 'https://api.moysklad.ru/api/remap/1.2', '/orders'),
      ),
    ).toBeUndefined()
    expect(
      catalogDatasetIdentity(config('odoo', 'https://demo.odoo.com', '/jsonrpc')),
    ).toBeUndefined()
    const odooWithDatabase = (name: string) =>
      config('odoo', 'https://demo.odoo.com', '/jsonrpc', {
        resources: [
          {
            key: 'sales',
            path: '/jsonrpc',
            query: {},
            body: { params: { args: [name, 7, '{{secret:apiKey}}'] } },
          },
        ],
      })
    expect(catalogDatasetIdentity(odooWithDatabase('companyA'))).toBe(
      'catalog:odoo:demo.odoo.com:companyA',
    )
    expect(catalogDatasetIdentity(odooWithDatabase('companyB'))).toBe(
      'catalog:odoo:demo.odoo.com:companyB',
    )
    expect(catalogDatasetIdentity(odooWithDatabase('companyA'))).not.toBe(
      catalogDatasetIdentity(odooWithDatabase('companyB')),
    )
  })
})

describe('all-resource catalog scope identity', () => {
  it('detects secondary catalog datasets changing while allowing ordinary filters', () => {
    const first = config('airtable', 'https://api.airtable.com/v0', '/appAAAA/tblAAAA')
    const before: RestConfig = {
      ...first,
      resources: [
        { ...first.resources[0]!, key: 'first' },
        { ...first.resources[0]!, key: 'second', path: '/appAAAA/tblBBBB' },
      ],
    }
    const filtered: RestConfig = {
      ...before,
      resources: before.resources.map((resource) => ({
        ...resource,
        query: { ...resource.query, limit: '10' },
      })),
    }
    const mixed: RestConfig = {
      ...before,
      resources: before.resources.map((resource) =>
        resource.key === 'second' ? { ...resource, path: '/appAAAA/tblCCCC' } : resource,
      ),
    }
    expect(sameCatalogDatasetScopes(before, filtered)).toBe(true)
    expect(sameCatalogDatasetScopes(before, mixed)).toBe(false)
  })

  it('rejects a changed Yandex Metrica counter in a secondary report, but not metric filters', () => {
    const first = config('yandex_metrica', 'https://api-metrika.yandex.net', '/stat/v1/data')
    const original: RestConfig = {
      ...first,
      resources: [
        { ...first.resources[0]!, key: 'visits', query: { ids: '123' } },
        { ...first.resources[0]!, key: 'revenue', query: { ids: '123', metrics: 'ym:s:visits' } },
      ],
    }
    const different: RestConfig = {
      ...original,
      resources: original.resources.map((resource) =>
        resource.key === 'revenue'
          ? { ...resource, query: { ids: '456', metrics: 'ym:s:visits' } }
          : resource,
      ),
    }
    const filtered: RestConfig = {
      ...original,
      resources: original.resources.map((resource) =>
        resource.key === 'revenue'
          ? { ...resource, query: { ids: '123', metrics: 'ym:s:pageviews' } }
          : resource,
      ),
    }
    expect(sameCatalogDatasetScopes(original, different)).toBe(false)
    expect(sameCatalogDatasetScopes(original, filtered)).toBe(true)
  })
})

describe('authenticated account verification', () => {
  it('binds Intercom OAuth to authenticated app.id_code and requires the matching data region', async () => {
    const policy = {} as never
    const oauth = config('intercom', 'https://api.eu.intercom.io', '/contacts', {
      auth: { kind: 'oauth2', client: 'intercom' },
    })
    const calls: Array<{ url: URL; headers: Readonly<Record<string, string>> }> = []
    const response =
      (region: unknown, id: unknown, status = 200): RestTransport =>
      async (req) => {
        calls.push(req)
        return {
          status,
          body: {
            type: 'admin',
            id: 'representative_1',
            app: { type: 'app', id_code: id, region },
          },
          headers: {},
          bytes: 0,
          durationMs: 0,
        }
      }
    expect(catalogDatasetIdentity(oauth)).toBeUndefined()
    const trusted = response('EU', 'workspace_Alpha')
    expect(
      await verifiedRemoteAccountIdentity(oauth, { accessToken: 'token-one' }, policy, trusted),
    ).toBe('account:intercom:eu:workspace_Alpha')
    expect(
      await verifiedRemoteAccountIdentity(oauth, { accessToken: 'token-two' }, policy, trusted),
    ).toBe('account:intercom:eu:workspace_Alpha')
    expect(calls[0]?.url.href).toBe('https://api.eu.intercom.io/me')
    expect(calls[0]?.headers['authorization']).toBe('Bearer token-one')
    expect(
      await reconnectMatchesAccount(
        oauth,
        'rest-api:account:intercom:eu:workspace_Alpha',
        undefined,
        { accessToken: 'new-token' },
        policy,
        trusted,
      ),
    ).toBe(true)
    expect(
      await reconnectMatchesAccount(
        oauth,
        'rest-api:account:intercom:eu:workspace_Alpha',
        undefined,
        { accessToken: 'other-token' },
        policy,
        response('EU', 'workspace_Foreign'),
      ),
    ).toBe(false)
    for (const [region, id, status] of [
      ['US', 'workspace_Alpha', 200],
      ['EU', '../../evil', 200],
      ['EU', 'workspace_Alpha', 403],
      [undefined, 'workspace_Alpha', 200],
    ] as const)
      await expect(
        verifiedRemoteAccountIdentity(
          oauth,
          { accessToken: 'token' },
          policy,
          response(region, id, status),
        ),
      ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(
      verifiedRemoteAccountIdentity(
        { ...oauth, baseUrl: 'https://api.eu.intercom.io.evil.test' },
        { accessToken: 'token' },
        policy,
        trusted,
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(
      verifiedRemoteAccountIdentity(
        { ...oauth, auth: { kind: 'oauth2', client: 'pipedrive' } },
        { accessToken: 'token' },
        policy,
        trusted,
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })

  it('binds Pipedrive OAuth and API-key users to the verified company ID, not a mutable host', async () => {
    const policy = {} as never
    const seen: Array<{ url: URL; headers: Readonly<Record<string, string>> }> = []
    const transport: RestTransport = async (req) => {
      seen.push(req)
      return {
        status: 200,
        body: { success: true, data: { company_id: 12345, company_domain: 'acme' } },
        headers: {},
        bytes: 0,
        durationMs: 0,
      }
    }
    const oauth = config('pipedrive', 'https://acme.pipedrive.com/api/v2', '/deals', {
      auth: { kind: 'oauth2', client: 'pipedrive' },
    })
    expect(catalogDatasetIdentity(oauth)).toBe('catalog:pipedrive:acme.pipedrive.com')
    expect(
      await verifiedRemoteAccountIdentity(oauth, { accessToken: 'pd-fixture' }, policy, transport),
    ).toBe('account:pipedrive:12345')
    expect(seen[0]?.url.toString()).toBe('https://acme.pipedrive.com/api/v1/users/me')
    expect(seen[0]?.headers['authorization']).toBe('Bearer pd-fixture')

    const key = config('pipedrive', 'https://acme.pipedrive.com/api/v2', '/deals', {
      auth: { kind: 'api_key_header', headerName: 'x-api-token' },
    })
    expect(await verifiedRemoteAccountIdentity(key, { apiKey: 'key' }, policy, transport)).toBe(
      'account:pipedrive:12345',
    )
    expect(seen[1]?.headers['x-api-token']).toBe('key')
  })

  it('rejects unverified Pipedrive company IDs, account hosts and provider errors', async () => {
    const policy = {} as never
    const oauth = config('pipedrive', 'https://acme.pipedrive.com/api/v2', '/deals', {
      auth: { kind: 'oauth2', client: 'pipedrive' },
    })
    const transport =
      (company_id: unknown, domain: unknown, status = 200): RestTransport =>
      async () => ({
        status,
        body: { success: true, data: { company_id, company_domain: domain } },
        headers: {},
        bytes: 0,
        durationMs: 0,
      })
    for (const [id, domain, status] of [
      [undefined, 'acme', 200],
      [0, 'acme', 200],
      [12345, 'other', 200],
      [12345, 'acme', 403],
    ] as const)
      await expect(
        verifiedRemoteAccountIdentity(
          oauth,
          { accessToken: 'fixture' },
          policy,
          transport(id, domain, status),
        ),
      ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(
      verifiedRemoteAccountIdentity(
        { ...oauth, baseUrl: 'https://acme.pipedrive.com.evil.test/api/v2' },
        { accessToken: 'fixture' },
        policy,
        transport(12345, 'acme'),
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })

  it('verifies the Direct advertiser ID for owner and agency tokens, not OAuth user/login', async () => {
    const policy = {} as never
    const requested: Array<{
      method?: string
      url: URL
      headers: Readonly<Record<string, string>>
      body?: string
    }> = []
    const transport: RestTransport = async (request) => {
      requested.push(request)
      return {
        status: 200,
        body: { result: { Clients: [{ ClientId: 219876543 }] } },
        headers: {},
        bytes: 0,
        durationMs: 0,
      }
    }
    const direct = config('yandex-direct', 'https://api.direct.yandex.com/json/v501', '/reports')
    expect(catalogDatasetIdentity(direct)).toBeUndefined()
    expect(
      await verifiedRemoteAccountIdentity(direct, { token: 'synthetic' }, policy, transport),
    ).toBe('account:yandex-direct:219876543')
    const agency = config('yandex-direct', 'https://api.direct.yandex.com/json/v501', '/reports', {
      auth: { kind: 'oauth2', client: 'yandex-direct' },
      staticHeaders: { 'Client-Login': 'agency-client' },
    })
    expect(
      await verifiedRemoteAccountIdentity(agency, { accessToken: 'synthetic' }, policy, transport),
    ).toBe('account:yandex-direct:219876543')
    expect(requested).toHaveLength(2)
    expect(requested[1]!.method).toBe('POST')
    expect(requested[1]!.url.pathname).toBe('/json/v501/clients')
    expect(requested[1]!.headers['Client-Login']).toBe('agency-client')
    expect(JSON.parse(requested[1]!.body!)).toEqual({
      method: 'get',
      params: { FieldNames: ['ClientId'] },
    })
    await expect(
      verifiedRemoteAccountIdentity(direct, { token: 'synthetic' }, policy, async () => ({
        status: 200,
        body: { result: { Clients: [] } },
        headers: {},
        bytes: 0,
        durationMs: 0,
      })),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })

  const policy = {} as never
  const opts = (body: unknown, status = 200): RestTransport =>
    vi.fn(async () => ({ status, body, headers: {}, bytes: 0, durationMs: 0 }))
  it('discovers MoySklad accountId independently of employee token', async () => {
    const mock = opts({ accountId: '59de7a4b-204c-11ec-c0a8-300e00000002', id: 'employee-1' })
    const c = config('moysklad', 'https://api.moysklad.ru/api/remap/1.2', '/entity/customerorder')
    expect(await verifiedRemoteAccountIdentity(c, { token: 'synthetic' }, policy, mock)).toBe(
      'account:moysklad:59de7a4b-204c-11ec-c0a8-300e00000002',
    )
    expect(mock).toHaveBeenCalledOnce()
    expect((mock as ReturnType<typeof vi.fn>).mock.calls[0]![0].url.pathname).toBe(
      '/api/remap/1.2/context/employee',
    )
    // JSON API 1.2 refuses any other Accept value with HTTP 400 (error 1062).
    expect((mock as ReturnType<typeof vi.fn>).mock.calls[0]![0].headers.accept).toBe(
      'application/json;charset=utf-8',
    )
  })
  it('deduplicates Zendesk Sell by authenticated account rather than employee ID', async () => {
    const c = config('zendesk_sell', 'https://api.getbase.com/v2', '/deals')
    const transport = vi.fn(async (_request: { url: URL }) => ({
      status: 200,
      body: { data: { id: 424242, name: 'Account' } },
      headers: {},
      bytes: 0,
      durationMs: 0,
    }))
    expect(
      await verifiedRemoteAccountIdentity(c, { token: 'synthetic' }, {} as never, transport),
    ).toBe('account:zendesk_sell:424242')
    expect(transport).toHaveBeenCalledOnce()
    expect(transport.mock.calls[0]![0].url.pathname).toBe('/v2/accounts/self')
  })
  it('derives a stable UIS app_id from authenticated get.account, not the Data API hostname', async () => {
    const c = config('uis', 'https://dataapi.uiscom.ru', '/v2.0', {
      auth: { kind: 'body_template', fields: ['token'] },
    })
    const sent: Array<{ url: URL; method?: string; body?: string }> = []
    const transport: RestTransport = async (request) => {
      sent.push(request)
      return {
        status: 200,
        body: { jsonrpc: '2.0', result: { data: [{ app_id: 1029384 }] } },
        headers: {},
        bytes: 0,
        durationMs: 0,
      }
    }
    expect(await verifiedRemoteAccountIdentity(c, { token: 'key-a' }, policy, transport)).toBe(
      'account:uis:1029384',
    )
    expect(await verifiedRemoteAccountIdentity(c, { token: 'key-b' }, policy, transport)).toBe(
      'account:uis:1029384',
    )
    expect(sent[0]!.url.href).toBe('https://dataapi.uiscom.ru/v2.0')
    expect(sent[0]!.method).toBe('POST')
    expect(JSON.parse(sent[0]!.body!)).toMatchObject({
      method: 'get.account',
      params: { access_token: 'key-a' },
    })
    await expect(
      verifiedRemoteAccountIdentity(
        c,
        { token: 'key-c' },
        policy,
        opts({ result: { data: [{ app_id: 12 }, { app_id: 13 }] } }),
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(
      verifiedRemoteAccountIdentity(
        c,
        { token: 'key-d' },
        policy,
        opts({ result: { data: [{ app_id: 12 }] } }, 403),
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })

  it('detects Close organization shared by separate API keys, never the employee id', async () => {
    const c = config('close', 'https://api.close.com/api/v1', '/opportunity/', {
      auth: { kind: 'basic', passwordOptional: true },
    })
    const response = opts({
      id: 'user_Different',
      organizations: [{ id: 'orga_RbREgmiiwcr1w2b4cOnCMQaQPSIFxMqAD2Dh243uxcH' }],
    })
    const first = await verifiedRemoteAccountIdentity(c, { username: 'key-one' }, policy, response)
    const second = await verifiedRemoteAccountIdentity(c, { username: 'key-two' }, policy, response)
    expect(first).toBe('account:close:orga_RbREgmiiwcr1w2b4cOnCMQaQPSIFxMqAD2Dh243uxcH')
    expect(second).toBe(first)
    const ambiguous = opts({
      id: 'user_1',
      organizations: [{ id: 'orga_AAAAAAAAAAAAAA' }, { id: 'orga_BBBBBBBBBBBBBB' }],
    })
    await expect(
      verifiedRemoteAccountIdentity(c, { username: 'key-one' }, policy, ambiguous),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })
  it('identifies Copper by its authenticated Account id, not API key holder email', async () => {
    const c = config('copper', 'https://api.copper.com/developer_api/v1', '/opportunities/search', {
      auth: { kind: 'api_key_header', headerName: 'X-PW-AccessToken' },
      staticHeaders: { 'X-PW-Application': 'developer_api', 'X-PW-UserEmail': 'owner@example.com' },
    })
    const mock = opts({ id: 123, name: 'Company Name' })
    expect(await verifiedRemoteAccountIdentity(c, { apiKey: 'synthetic' }, policy, mock)).toBe(
      'account:copper:123',
    )
    expect((mock as ReturnType<typeof vi.fn>).mock.calls[0]![0].headers['X-PW-UserEmail']).toBe(
      'owner@example.com',
    )
    expect((mock as ReturnType<typeof vi.fn>).mock.calls[0]![0].url.pathname).toBe(
      '/developer_api/v1/account',
    )
    const missing = config(
      'copper',
      'https://api.copper.com/developer_api/v1',
      '/opportunities/search',
      {
        auth: { kind: 'api_key_header', headerName: 'X-PW-AccessToken' },
      },
    )
    await expect(
      verifiedRemoteAccountIdentity(missing, { apiKey: 'synthetic' }, policy, mock),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })

  it('discovers HubSpot portalId rather than a shared API domain', async () => {
    const c = config('hubspot', 'https://api.hubapi.com', '/crm/v3/objects/deals', {
      auth: { kind: 'oauth2', client: 'hubspot' },
    })
    const mock = opts({ portalId: 2519445 })
    expect(await verifiedRemoteAccountIdentity(c, { accessToken: 'synthetic' }, policy, mock)).toBe(
      'account:hubspot:2519445',
    )
  })

  it('identifies Square merchant and Wildberries seller through fixed read-only endpoints', async () => {
    const square = config('square', 'https://connect.squareup.com/v2', '/payments')
    expect(
      await verifiedRemoteAccountIdentity(
        square,
        { token: 'synthetic' },
        policy,
        opts({ merchant: { id: 'DM7VKY8Q63GNP' } }),
      ),
    ).toBe('account:square:DM7VKY8Q63GNP')
    const wb = config('wildberries', 'https://marketplace-api.wildberries.ru', '/api/v3/orders', {
      auth: { kind: 'header_template', headerName: 'Authorization', template: '{{secret:token}}' },
    })
    const mocked = opts({ sid: 'a1b2c3d4-0000-0000-0000-000000000000' })
    expect(await verifiedRemoteAccountIdentity(wb, { token: 'synthetic' }, policy, mocked)).toBe(
      'account:wildberries:a1b2c3d4-0000-0000-0000-000000000000',
    )
    expect((mocked as ReturnType<typeof vi.fn>).mock.calls[0]![0].url.hostname).toBe(
      'common-api.wildberries.ru',
    )
  })
  it('validates the authorized Calendly organization and merchant Basic account IDs', async () => {
    const org = 'https://api.calendly.com/organizations/AAAAAAAAAAAAAAAA'
    const c = config('calendly', 'https://api.calendly.com', '/scheduled_events', {
      resources: [{ path: '/scheduled_events', query: { organization: org } }],
    })
    expect(
      await verifiedRemoteAccountIdentity(
        c,
        { token: 'synthetic' },
        policy,
        opts({ resource: { current_organization: org } }),
      ),
    ).toBe('account:calendly:' + org)
    const other = config('calendly', 'https://api.calendly.com', '/scheduled_events', {
      resources: [{ path: '/scheduled_events', query: { organization: org + 'OTHER' } }],
    })
    await expect(
      verifiedRemoteAccountIdentity(
        other,
        { token: 'synthetic' },
        policy,
        opts({ resource: { current_organization: org } }),
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    const payment = config('yookassa', 'https://api.yookassa.ru/v3', '/payments', {
      auth: { kind: 'basic' },
    })
    expect(
      await verifiedRemoteAccountIdentity(
        payment,
        { username: 'SHOP_123', password: 'synthetic' },
        policy,
      ),
    ).toBe('account:yookassa:SHOP_123')
  })

  it('rejects an OAuth token for a different HubSpot account even on the same API host', async () => {
    const c = config('hubspot', 'https://api.hubapi.com', '/crm/v3/objects/deals', {
      auth: { kind: 'oauth2', client: 'hubspot' },
    })
    const mock = vi.fn(async (request: { headers: Record<string, string> }) => ({
      status: 200,
      body: { portalId: request.headers.authorization?.endsWith('token-A') ? 100 : 200 },
      headers: {},
      bytes: 0,
      durationMs: 0,
    }))
    expect(
      await reconnectMatchesAccount(
        c,
        'rest-api:account:hubspot:100',
        undefined,
        { accessToken: 'token-B' },
        policy,
        mock,
      ),
    ).toBe(false)
    expect(
      await reconnectMatchesAccount(
        c,
        'rest-api:account:hubspot:100',
        undefined,
        { accessToken: 'token-A' },
        policy,
        mock,
      ),
    ).toBe(true)
    expect(
      await reconnectMatchesAccount(
        c,
        undefined,
        { accessToken: 'token-A' },
        { accessToken: 'token-B' },
        policy,
        mock,
      ),
    ).toBe(false)
  })
  it('does not interpret a same shared API hostname as a verified identity', async () => {
    const c = config('some-custom-api', 'https://api.example.com', '/orders')
    expect(
      await reconnectMatchesAccount(
        c,
        undefined,
        undefined,
        { token: 'changed' },
        policy,
        opts({}),
      ),
    ).toBe(true)
  })

  it('fails closed on authorization failure or missing account ID', async () => {
    const c = config('moysklad', 'https://api.moysklad.ru/api/remap/1.2', '/entity/customerorder')
    await expect(
      verifiedRemoteAccountIdentity(c, { token: 'synthetic' }, policy, opts({}, 403)),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(
      verifiedRemoteAccountIdentity(c, { token: 'synthetic' }, policy, opts({ id: 'employee' })),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(
      verifiedRemoteAccountIdentity(
        config('hubspot', 'https://evil.test', '/deals'),
        { token: 'synthetic' },
        policy,
        opts({ portalId: 1 }),
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })
})

describe('legacy active connection dedup preflight', () => {
  const policy = {} as never
  const old = (
    id: string,
    template: string,
    baseUrl: string,
    path: string,
    status: 'connected' | 'disconnected' = 'connected',
    overrides: Record<string, unknown> = {},
  ) => {
    const { timezone: _invalidTestTimezone, ...canonical } = config(template, baseUrl, path)
    return {
      id,
      providerKey: 'rest-api',
      health: { status },
      config: { ...canonical, ...overrides },
    } as unknown as Connection
  }

  it('rejects same Airtable table despite different display names while allowing another table', async () => {
    const a = old('old_table', 'airtable', 'https://api.airtable.com/v0', '/appAbc/tblXyZ')
    const incoming = config('airtable', 'https://api.airtable.com/v0', '/appAbc/tblXyZ')
    const vault = vi.fn(async () => ({ token: 'must-not-be-read' }))
    expect(
      await hasActiveLegacySourceDuplicate(
        [a],
        incoming,
        'catalog:airtable:appAbc/tblXyZ',
        vault,
        policy,
      ),
    ).toBe(true)
    expect(
      await hasActiveLegacySourceDuplicate(
        [a],
        incoming,
        'catalog:airtable:appAbc/tblOther',
        vault,
        policy,
      ),
    ).toBe(false)
    expect(vault).not.toHaveBeenCalled()
  })

  it('compares different MoySklad users by authenticated company accountId', async () => {
    const incoming = config(
      'moysklad',
      'https://api.moysklad.ru/api/remap/1.2',
      '/entity/customerorder',
    )
    const oldAccount = old('old_moysklad', 'moysklad', incoming.baseUrl, '/entity/customerorder')
    const vault = vi.fn(async () => ({ token: 'old-user-credential' }))
    const transport = vi.fn(async () => ({
      status: 200,
      body: { accountId: '59de7a4b-204c-11ec-c0a8-300e00000002' },
      headers: {},
      bytes: 0,
      durationMs: 0,
    }))
    expect(
      await hasActiveLegacySourceDuplicate(
        [oldAccount],
        incoming,
        'account:moysklad:59de7a4b-204c-11ec-c0a8-300e00000002',
        vault,
        policy,
        transport,
      ),
    ).toBe(true)
    expect(
      await hasActiveLegacySourceDuplicate(
        [oldAccount],
        incoming,
        'account:moysklad:59de7a4b-204c-11ec-c0a8-300e00000003',
        vault,
        policy,
        transport,
      ),
    ).toBe(false)
    expect(vault).toHaveBeenCalledWith('old_moysklad')
  })

  it('checks historical Pipedrive hostname identities against a stable company ID', async () => {
    const incoming = config('pipedrive', 'https://newname.pipedrive.com/api/v2', '/deals', {
      auth: { kind: 'oauth2', client: 'pipedrive' },
    })
    const previous = {
      ...old('legacy', 'pipedrive', 'https://acme.pipedrive.com/api/v2', '/deals', 'connected', {
        auth: { kind: 'api_key_header', headerName: 'x-api-token' },
      }),
      sourceIdentity: 'rest-api:catalog:pipedrive:acme.pipedrive.com',
    }
    const vault = vi.fn(async () => ({ apiKey: 'old-fixture' }))
    const transport: RestTransport = async (req) => ({
      status: 200,
      body: {
        success: true,
        data: { company_id: 12345, company_domain: req.url.hostname.split('.')[0] },
      },
      headers: {},
      bytes: 0,
      durationMs: 0,
    })
    expect(
      await hasActiveLegacySourceDuplicate(
        [previous],
        incoming,
        'account:pipedrive:12345',
        vault,
        policy,
        transport,
      ),
    ).toBe(true)
    expect(vault).toHaveBeenCalledWith('legacy')
    expect(
      await hasActiveLegacySourceDuplicate(
        [previous],
        incoming,
        'account:pipedrive:98765',
        vault,
        policy,
        transport,
      ),
    ).toBe(false)
    const modern = {
      ...previous,
      sourceIdentity: 'rest-api:account:pipedrive:12345',
    }
    vault.mockClear()
    expect(
      await hasActiveLegacySourceDuplicate(
        [modern],
        incoming,
        'account:pipedrive:12345',
        vault,
        policy,
        transport,
      ),
    ).toBe(false)
    expect(vault).not.toHaveBeenCalled()
  })

  it('allows legacy Pipedrive reconnect only after both grants prove the same company ID', async () => {
    const policy = {} as never
    const configFor = config('pipedrive', 'https://acme.pipedrive.com/api/v2', '/deals', {
      auth: { kind: 'oauth2', client: 'pipedrive' },
    })
    const transport: RestTransport = async (req) => ({
      status: 200,
      body: {
        success: true,
        data: {
          company_id: req.headers['authorization'] === 'Bearer different' ? 67890 : 12345,
          company_domain: 'acme',
        },
      },
      headers: {},
      bytes: 0,
      durationMs: 0,
    })
    expect(
      await reconnectMatchesAccount(
        configFor,
        'rest-api:catalog:pipedrive:acme.pipedrive.com',
        { accessToken: 'old' },
        { accessToken: 'new' },
        policy,
        transport,
      ),
    ).toBe(true)
    expect(
      await reconnectMatchesAccount(
        configFor,
        'rest-api:catalog:pipedrive:acme.pipedrive.com',
        { accessToken: 'old' },
        { accessToken: 'different' },
        policy,
        transport,
      ),
    ).toBe(false)
  })

  it('never lets malformed same-provider legacy sources bypass dedup', async () => {
    const incoming = config('airtable', 'https://api.airtable.com/v0', '/appAbc/tblXyZ')
    const invalid = old('invalid', 'airtable', incoming.baseUrl, '/appAbc/tblXyZ', 'connected', {
      resources: 'not-a-resource-array',
    })
    await expect(
      hasActiveLegacySourceDuplicate(
        [invalid],
        incoming,
        'catalog:airtable:appAbc/tblXyZ',
        vi.fn(),
        policy,
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })

  it('does not compare disconnected history, foreign providers, or verified new rows', async () => {
    const incoming = config('airtable', 'https://api.airtable.com/v0', '/appAbc/tblXyZ')
    const rows = [
      old('disconnected', 'airtable', incoming.baseUrl, '/appAbc/tblXyZ', 'disconnected'),
      old(
        'different-template',
        'google-analytics',
        'https://analyticsdata.googleapis.com/v1beta',
        '/properties/123:runReport',
      ),
      {
        ...old('verified', 'airtable', incoming.baseUrl, '/appAbc/tblXyZ'),
        sourceIdentity: 'rest-api:catalog:airtable:appAbc/tblXyZ',
      },
    ]
    const vault = vi.fn()
    expect(
      await hasActiveLegacySourceDuplicate(
        rows,
        incoming,
        'catalog:airtable:appAbc/tblXyZ',
        vault,
        policy,
      ),
    ).toBe(false)
    expect(vault).not.toHaveBeenCalled()
  })

  it('fails closed when a historical shared-host account cannot be verified', async () => {
    const incoming = config('hubspot', 'https://api.hubapi.com', '/crm/v3/objects/deals')
    const oldRecord = old('old_hubspot', 'hubspot', incoming.baseUrl, '/crm/v3/objects/deals')
    await expect(
      hasActiveLegacySourceDuplicate(
        [oldRecord],
        incoming,
        'account:hubspot:123',
        vi.fn(async () => ({ token: 'old' })),
        policy,
        vi.fn(async () => ({ status: 403, body: null, headers: {}, bytes: 0, durationMs: 0 })),
      ),
    ).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })
})
