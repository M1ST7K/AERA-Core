import { describe, expect, it, vi } from 'vitest'
import {
  AccountIdentityVerificationError,
  catalogDatasetIdentity,
  verifiedRemoteAccountIdentity,
} from './source-account-identity'
import type { RestConfig, RestTransport } from '@aera/connector-rest'

function config(template: string, baseUrl: string, path: string, extras: Record<string, unknown> = {}): RestConfig {
  return {
    template, baseUrl, auth: { kind: 'bearer' },
    resources: [{ key: 'records', path, entityType: 'order', query: {}, pagination: { kind: 'none' }, responseRoot: '', idPath: 'id', pageSize: 100 }],
    staticHeaders: {}, timezone: 'UTC',
    ...extras,
  } as unknown as RestConfig
}

describe('catalog dataset identities', () => {
  it('preserves distinct nested datasets on shared API hosts', () => {
    expect(catalogDatasetIdentity(config('airtable', 'https://api.airtable.com/v0', '/appAAAA/tblAAAA'))).not.toBe(
      catalogDatasetIdentity(config('airtable', 'https://api.airtable.com/v0', '/appAAAA/tblBBBB')),
    )
    expect(catalogDatasetIdentity(config('google-analytics', 'https://analyticsdata.googleapis.com/v1beta', '/properties/123:runReport'))).toBe('catalog:google-analytics:123')
    expect(catalogDatasetIdentity(config('google-ads', 'https://googleads.googleapis.com/v25', '/customers/1234567890/googleAds:search'))).toBe('catalog:google-ads:1234567890')
    expect(catalogDatasetIdentity(config('meta-ads', 'https://graph.facebook.com/v25', '/act_123/insights'))).toBe('catalog:meta-ads:123')
  })
  it('scopes merchant tenants and additional providers without trusting shared hosts', () => {
    expect(catalogDatasetIdentity(config('shopify','https://ACME.myshopify.com/admin/api/2026-10','/graphql.json'))).toBe('catalog:shopify:acme.myshopify.com')
    expect(catalogDatasetIdentity(config('retailcrm','https://team.retailcrm.ru/api/v5','/orders'))).toBe('catalog:retailcrm:team.retailcrm.ru')
    expect(catalogDatasetIdentity(config('bigcommerce','https://api.bigcommerce.com/stores/hashAAA','/orders'))).toBe('catalog:bigcommerce:hashaaa')
    expect(catalogDatasetIdentity(config('yandex_market','https://api.partner.market.yandex.ru','/v1/businesses/123/orders'))).toBe('catalog:yandex_market:123')
    expect(catalogDatasetIdentity(config('tbank','https://business.tbank.ru/openapi','/api/v1/statement',{ resources: [{key:'records',path:'/api/v1/statement',query:{accountNumber:'40817810000001234567'}}] }))).toBe('catalog:tbank:40817810000001234567')
    expect(catalogDatasetIdentity(config('hubspot','https://api.hubapi.com','/deals'))).toBeUndefined()
    expect(catalogDatasetIdentity(config('moysklad','https://api.moysklad.ru/api/remap/1.2','/orders'))).toBeUndefined()
    expect(catalogDatasetIdentity(config('odoo','https://demo.odoo.com','/jsonrpc'))).toBeUndefined()
  })
})

describe('authenticated account verification', () => {
  const policy = {} as never
  const opts = (body: unknown, status=200): RestTransport =>
    vi.fn(async () => ({ status, body, headers: {}, bytes: 0, durationMs: 0 }))
  it('discovers MoySklad accountId independently of employee token', async () => {
    const mock = opts({accountId:'59de7a4b-204c-11ec-c0a8-300e00000002', id:'employee-1'})
    const c = config('moysklad','https://api.moysklad.ru/api/remap/1.2','/entity/customerorder')
    expect(await verifiedRemoteAccountIdentity(c,{token:'synthetic'},policy,mock)).toBe('account:moysklad:59de7a4b-204c-11ec-c0a8-300e00000002')
    expect(mock).toHaveBeenCalledOnce()
    expect((mock as ReturnType<typeof vi.fn>).mock.calls[0]![0].url.pathname).toBe('/api/remap/1.2/context/employee')
  })
  it('discovers HubSpot portalId rather than a shared API domain', async () => {
    const c = config('hubspot','https://api.hubapi.com','/crm/v3/objects/deals',{auth:{kind:'oauth2',client:'hubspot'}})
    const mock = opts({portalId:2519445})
    expect(await verifiedRemoteAccountIdentity(c,{accessToken:'synthetic'},policy,mock)).toBe('account:hubspot:2519445')
  })
  it('fails closed on authorization failure or missing account ID', async () => {
    const c=config('moysklad','https://api.moysklad.ru/api/remap/1.2','/entity/customerorder')
    await expect(verifiedRemoteAccountIdentity(c,{token:'synthetic'},policy,opts({},403))).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(verifiedRemoteAccountIdentity(c,{token:'synthetic'},policy,opts({id:'employee'}))).rejects.toBeInstanceOf(AccountIdentityVerificationError)
    await expect(verifiedRemoteAccountIdentity(config('hubspot','https://evil.test','/deals'),{token:'synthetic'},policy,opts({portalId:1}))).rejects.toBeInstanceOf(AccountIdentityVerificationError)
  })
})
