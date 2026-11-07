import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { compileOAuthPreset } from './compile'
import { GLOBAL_PRESETS } from './global'
import { CONNECTOR_OAUTH_APPLICATIONS } from './oauth-applications'
import {
  allowShopifyTokenUrl,
  canonicalShopifyShop,
  shopifyOAuthAccount,
  verifyShopifyOAuthCallback,
  SHOPIFY_OAUTH_APPLICATION,
} from './shopify-oauth'

const NOW = new Date('2026-11-07T14:00:00.000Z')
const SECRET = 'shopify-fixture-secret-not-production'
const VALUES = { shop: 'demo.myshopify.com' }
const STATE = 'signed-state.from-core'
const CODE = 'shopify-test-code'

function signedCallback(params: Record<string, string>) {
  const fields = { code: CODE, state: STATE, ...params }
  const msg = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
  const hmac = createHmac('sha256', SECRET).update(msg).digest('hex')
  return {
    code: CODE,
    state: STATE,
    params: { ...params, hmac },
    values: VALUES,
    clientSecret: SECRET,
    now: NOW,
  }
}

describe('Shopify connector-owned OAuth contract', () => {
  it('resolves exactly one canonical shop host, never a user-controlled origin', () => {
    expect(canonicalShopifyShop('demo')).toBe('demo.myshopify.com')
    expect(canonicalShopifyShop('DEMO.MYSHOPIFY.COM')).toBe('demo.myshopify.com')
    for (const invalid of [
      '',
      'demo.myshopify.com.evil.invalid',
      'https://demo.myshopify.com',
      'demo.myshopify.com:443',
      'demo.myshopify.com/path',
      'foo.bar.myshopify.com',
      '127.0.0.1',
      'demo..myshopify.com',
      'demo@myshopify.com',
    ])
      expect(canonicalShopifyShop(invalid)).toBeNull()
    expect(shopifyOAuthAccount({ shop: 'demo' })).toMatchObject({
      authorizeUrl: 'https://demo.myshopify.com/admin/oauth/authorize',
      tokenUrl: 'https://demo.myshopify.com/admin/oauth/access_token',
      values: { shop: 'demo.myshopify.com' },
    })
    expect(shopifyOAuthAccount({ shop: 'demo.myshopify.com.attacker.invalid' })).toBeNull()
  })

  it('allows only a fixed shop token endpoint for per-store refresh credentials', () => {
    expect(allowShopifyTokenUrl('https://demo.myshopify.com/admin/oauth/access_token')).toBe(true)
    for (const invalid of [
      'http://demo.myshopify.com/admin/oauth/access_token',
      'https://demo.myshopify.com.evil.invalid/admin/oauth/access_token',
      'https://demo.myshopify.com/admin/oauth/access_token/other',
      'https://demo.myshopify.com/admin/oauth/access_token?redirect=https://evil.invalid',
      'https://demo.myshopify.com:8080/admin/oauth/access_token',
      'https://127.0.0.1/admin/oauth/access_token',
    ])
      expect(allowShopifyTokenUrl(invalid)).toBe(false)
  })

  it('verifies merchant HMAC, shop, timestamp and code before exchange', () => {
    const good = signedCallback({
      shop: 'demo.myshopify.com',
      timestamp: String(NOW.getTime() / 1000),
      host: 'c2hvcGlmeS5jb20=',
    })
    expect(verifyShopifyOAuthCallback(good)).toBe(true)
    expect(verifyShopifyOAuthCallback({ ...good, code: 'attacker-code' })).toBe(false)
    expect(verifyShopifyOAuthCallback({ ...good, state: 'swapped-state' })).toBe(false)
    expect(verifyShopifyOAuthCallback({ ...good, values: { shop: 'other.myshopify.com' } })).toBe(
      false,
    )
    expect(
      verifyShopifyOAuthCallback({
        ...good,
        params: { ...good.params, shop: 'evil.myshopify.com' },
      }),
    ).toBe(false)
    expect(verifyShopifyOAuthCallback({ ...good, clientSecret: 'incorrect-secret' })).toBe(false)
    expect(verifyShopifyOAuthCallback({ ...good, now: new Date(NOW.getTime() + 700_000) })).toBe(
      false,
    )
    expect(
      verifyShopifyOAuthCallback({ ...good, params: { ...good.params, hmac: 'a'.repeat(64) } }),
    ).toBe(false)
    expect(
      verifyShopifyOAuthCallback({ ...good, params: { ...good.params, code: 'other-code' } }),
    ).toBe(false)
    expect(
      verifyShopifyOAuthCallback({ ...good, params: { ...good.params, timestamp: '0' } }),
    ).toBe(false)
  })

  it('configures read-only offline grants and a dedicated access-token header', () => {
    expect(CONNECTOR_OAUTH_APPLICATIONS.shopify).toBe(SHOPIFY_OAUTH_APPLICATION.provider)
    expect(CONNECTOR_OAUTH_APPLICATIONS.airtable).toBeTruthy()
    expect(SHOPIFY_OAUTH_APPLICATION.provider.scope).toBe('read_orders,read_customers')
    expect(SHOPIFY_OAUTH_APPLICATION.provider.scope).not.toMatch(/write_/)
    const preset = GLOBAL_PRESETS.find(
      (candidate) => candidate.id === SHOPIFY_OAUTH_APPLICATION.id,
    )!
    expect(preset.method).toBe('api')
    if (preset.method !== 'api') throw new Error('not API')
    const compiled = compileOAuthPreset(preset, VALUES)
    expect(compiled.config.auth).toEqual({
      kind: 'oauth2',
      client: 'shopify',
      headerName: 'X-Shopify-Access-Token',
    })
    expect(compiled.config.baseUrl).toMatch(/^https:\/\/demo.myshopify.com\/admin\/api\//)
    expect(compiled.secrets).toEqual({})
  })
})
