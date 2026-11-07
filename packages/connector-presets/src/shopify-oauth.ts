import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Standalone merchant authorization-code grant. Provider-specific host selection and callback
 * verification remain inside the connector catalog, not the shared API/registry.
 *
 * https://shopify.dev/docs/apps/build/authentication-authorization/authenticate-standalone-apps
 */
const SHOP = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/
const SHORT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HEX_HMAC = /^[0-9a-f]{64}$/
const MAX_TIMESTAMP_SKEW_MS = 10 * 60_000

export function canonicalShopifyShop(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 255) return null
  const lower = raw.toLowerCase()
  const shop = SHORT.test(lower) ? `${lower}.myshopify.com` : lower
  return SHOP.test(shop) ? shop : null
}

export function shopifyOAuthAccount(values: Readonly<Record<string, string>>) {
  const shop = canonicalShopifyShop(values['shop'])
  if (!shop) return null
  return {
    values: { ...values, shop },
    authorizeUrl: `https://${shop}/admin/oauth/authorize`,
    tokenUrl: `https://${shop}/admin/oauth/access_token`,
  }
}

/** Only exact Shopify shop token endpoints may be refreshed from stored per-shop URLs. */
export function allowShopifyTokenUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return (
      url.protocol === 'https:' &&
      SHOP.test(url.hostname) &&
      !url.port &&
      !url.username &&
      !url.password &&
      url.pathname === '/admin/oauth/access_token' &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

export type ShopifyCallbackProof = {
  code: string
  state: string
  params: Readonly<Record<string, string>>
  values: Readonly<Record<string, string>>
  clientSecret: string
  now: Date
}

/**
 * Shopify signs the decoded callback parameters except hmac. Never exchange a merchant code
 * until HMAC, shop identity, timestamp and the AERA state are all valid.
 */
export function verifyShopifyOAuthCallback(input: ShopifyCallbackProof): boolean {
  const shop = canonicalShopifyShop(input.params['shop'])
  const expected = canonicalShopifyShop(input.values['shop'])
  const rawHmac = input.params['hmac']
  const timestamp = input.params['timestamp']
  if (
    !shop ||
    !expected ||
    shop !== expected ||
    !rawHmac ||
    !HEX_HMAC.test(rawHmac) ||
    !timestamp ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(input.now.getTime() - Number(timestamp) * 1000) > MAX_TIMESTAMP_SKEW_MS
  )
    return false

  // The website sends the code/state in dedicated fields. Never let the extras shadow them.
  if ('code' in input.params || 'state' in input.params) return false
  const fields = { code: input.code, state: input.state, ...input.params }
  delete (fields as Record<string, string>)['hmac']
  if (Object.values(fields).some((v) => typeof v !== 'string' || v.length > 4096)) return false
  const message = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const expectedMac = createHmac('sha256', input.clientSecret).update(message).digest()
  const received = Buffer.from(rawHmac, 'hex')
  return received.length === expectedMac.length && timingSafeEqual(received, expectedMac)
}

export const SHOPIFY_OAUTH_APPLICATION = {
  id: 'shopify',
  provider: {
    prefix: 'SHOPIFY',
    tokenRequest: 'form',
    scope: 'read_orders,read_customers',
    needsPortal: false,
    resolveAccount: shopifyOAuthAccount,
    verifyCallback: verifyShopifyOAuthCallback,
    allowTokenUrl: allowShopifyTokenUrl,
  },
} as const
