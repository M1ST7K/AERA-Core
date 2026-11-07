import { createHmac } from 'node:crypto'
import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import { SHOPIFY_OAUTH_APPLICATION } from './shopify-oauth'

/**
 * Private provider fixture. Core tests import only this interface so provider-specific wire
 * formats, hostnames, credentials, and mocked provider responses stay inside connector catalog.
 */
const SHOP = 'qa-store.myshopify.com'
const CLIENT_ID = 'shopify-fixture-id'
const CLIENT_SECRET = 'shopify-fixture-secret-only'
const ACCESS_TOKEN = 'shopify-fixture-token'

function response(status: number, body: unknown): JsonResponse {
  return { status, headers: {}, body, bytes: 0, durationMs: 1 }
}

function callback(state: string, now: Date, code = 'fixture-code') {
  const params = { shop: SHOP, timestamp: String(Math.floor(now.getTime() / 1000)) }
  const msg = Object.entries({ code, state, ...params })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
  const hmac = createHmac('sha256', CLIENT_SECRET).update(msg).digest('hex')
  return { code, state, params: { ...params, hmac } }
}

function transport(request: SafeRequest): JsonResponse | null {
  if (request.url.hostname !== SHOP) return null
  if (request.url.pathname === '/admin/oauth/access_token') {
    if (request.method !== 'POST') return response(405, { error: 'invalid_request' })
    const payload = new URLSearchParams(request.body)
    if (
      payload.get('client_id') !== CLIENT_ID ||
      payload.get('client_secret') !== CLIENT_SECRET ||
      payload.has('redirect_uri')
    )
      return response(401, { error: 'invalid_client' })
    if (payload.get('grant_type') === 'refresh_token') {
      if (payload.get('refresh_token') !== 'shopify-fixture-refresh-1')
        return response(401, { error: 'invalid_grant' })
      return response(200, {
        access_token: 'shopify-fixture-renewed-token',
        refresh_token: 'shopify-fixture-refresh-2',
        expires_in: 3600,
        scope: 'read_orders,read_customers',
      })
    }
    if (
      !['fixture-code', 'narrow-code'].includes(payload.get('code') ?? '') ||
      payload.get('expiring') !== '1' ||
      payload.has('grant_type')
    )
      return response(401, { error: 'invalid_grant' })
    return response(200, {
      access_token: ACCESS_TOKEN,
      scope: payload.get('code') === 'narrow-code' ? 'read_orders' : 'read_orders,read_customers',
      expires_in: 3600,
      refresh_token: 'shopify-fixture-refresh-1',
      refresh_token_expires_in: 7_776_000,
    })
  }
  if (request.url.pathname === '/admin/api/2025-07/graphql.json') {
    if (request.headers['X-Shopify-Access-Token'] !== ACCESS_TOKEN)
      return response(401, { errors: ['unauthorized'] })
    return response(200, {
      data: {
        orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        customers: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    })
  }
  return response(404, { errors: ['missing endpoint'] })
}

export const MERCHANT_OAUTH_TEST_CASE = {
  id: SHOPIFY_OAUTH_APPLICATION.id,
  client: {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: 'https://aera-platform.ru/api/connect/callback/shopify',
    tokenRequest: 'form' as const,
    allowTokenUrl: SHOPIFY_OAUTH_APPLICATION.provider.allowTokenUrl,
  },
  shop: SHOP,
  consentScope: SHOPIFY_OAUTH_APPLICATION.provider.scope,
  accessToken: ACCESS_TOKEN,
  callback,
  transport,
  tokenPath: '/admin/oauth/access_token',
  graphqlPath: '/admin/api/2025-07/graphql.json',
} as const
