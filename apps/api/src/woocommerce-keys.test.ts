import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type {
  ApiErrorDto,
  AuthSessionDto,
  OAuthCompletedDto,
  OAuthProvidersDto,
  OAuthStartDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { loadApiConfig } from './config'
import { signOAuthState, type OAuthRuntimeConfig } from './oauth'
import { parseStoreUrl } from './woocommerce-keys'

let clock = 1_790_000_000_000
const now = () => new Date(clock)
const SECRET = 's'.repeat(40)
const OAUTH: OAuthRuntimeConfig = {
  stateSecret: SECRET,
  clients: {},
  woocommerce: {
    callbackUrl: 'https://api.aera-platform.ru/v1/sources/oauth/woocommerce/keys',
    returnUrl: 'https://aera-platform.ru/api/connect/callback/woocommerce',
  },
}
const KEY = `ck_${'a1'.repeat(20)}`
const KEY_SECRET = `cs_${'b2'.repeat(20)}`

/** A WooCommerce store's REST API (docs shapes); no network. */
const storeRequests: SafeRequest[] = []
async function store(request: SafeRequest): Promise<JsonResponse> {
  storeRequests.push(request)
  const reply = (status: number, body: unknown): JsonResponse => ({
    status,
    headers: {},
    body,
    bytes: 0,
    durationMs: 1,
  })
  const basic = `Basic ${Buffer.from(`${KEY}:${KEY_SECRET}`).toString('base64')}`
  if (request.url.host !== 'shop.example.com' || request.headers['authorization'] !== basic)
    return reply(401, { code: 'woocommerce_rest_cannot_view' })
  return reply(200, [])
}

async function setup(oauth?: OAuthRuntimeConfig) {
  const verification = new Map<string, string>()
  const api = await bootstrapDemoApi({
    now,
    restTransport: store,
    ...(oauth ? { oauth } : {}),
    verificationMailer: {
      sendVerification: async (input) => {
        verification.set(input.email, input.token)
      },
    },
  })
  const request = async <T>(path: string, init: RequestInit) => {
    const res = await api.app.request(`/v1${path}`, init)
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T, text }
  }
  const call = <T>(token: string | null, method: string, path: string, body?: unknown) =>
    request<T>(path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const user = async (email: string) => {
    const reg = await call<AuthSessionDto>(null, 'POST', '/auth/register', {
      email,
      password: 'long enough password',
      displayName: 'Owner',
    })
    await call(null, 'POST', '/auth/email-verification/verify', {
      token: verification.get(email),
    })
    return reg.body.accessToken
  }
  const owner = await user(`owner-${Math.random()}@woo.example`)
  const ws = await call<WorkspaceSummaryDto>(owner, 'POST', '/workspaces', {
    name: 'Woo Co',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 2,
  })
  return { api, call, user, owner, workspaceId: ws.body.id }
}

/** What the store does after "Approve": post the key, then send the browser back. */
function approve(authorizeUrl: string) {
  const url = new URL(authorizeUrl)
  const state = url.searchParams.get('user_id')!
  const back = new URL(url.searchParams.get('return_url')!)
  return {
    state,
    back,
    keys: {
      key_id: 7,
      user_id: state,
      consumer_key: KEY,
      consumer_secret: KEY_SECRET,
      key_permissions: 'read',
    },
  }
}

describe('woocommerce store url', () => {
  it('accepts only a public https address and normalizes it', () => {
    expect(parseStoreUrl('https://shop.example.com/')).toBe('https://shop.example.com')
    expect(parseStoreUrl(' https://example.com/shop// ')).toBe('https://example.com/shop')
    for (const bad of [
      'http://shop.example.com',
      'https://user:pass@shop.example.com',
      'https://shop.example.com/?a=1',
      'https://shop.example.com/#x',
      'shop.example.com',
      42,
      `https://${'a'.repeat(260)}.com`,
    ])
      expect(parseStoreUrl(bad)).toBeNull()
  })
})

describe('config: woocommerce one-click key', () => {
  const base = { AERA_ENV: 'local', AERA_OAUTH_STATE_SECRET: SECRET }
  it('needs both urls, https, and the keys path', () => {
    const ok = loadApiConfig({
      ...base,
      WOOCOMMERCE_CALLBACK_URL: OAUTH.woocommerce!.callbackUrl,
      WOOCOMMERCE_RETURN_URL: OAUTH.woocommerce!.returnUrl,
    })
    expect(ok.oauth?.woocommerce).toEqual(OAUTH.woocommerce)
    expect(loadApiConfig(base).oauth).toBeUndefined()
    expect(() =>
      loadApiConfig({ ...base, WOOCOMMERCE_CALLBACK_URL: OAUTH.woocommerce!.callbackUrl }),
    ).toThrow(/WOOCOMMERCE_RETURN_URL/)
    expect(() =>
      loadApiConfig({
        ...base,
        WOOCOMMERCE_CALLBACK_URL: 'https://api.aera-platform.ru/v1/other',
        WOOCOMMERCE_RETURN_URL: OAUTH.woocommerce!.returnUrl,
      }),
    ).toThrow(/WOOCOMMERCE_CALLBACK_URL/)
    expect(() =>
      loadApiConfig({
        AERA_ENV: 'local',
        WOOCOMMERCE_CALLBACK_URL: OAUTH.woocommerce!.callbackUrl,
        WOOCOMMERCE_RETURN_URL: OAUTH.woocommerce!.returnUrl,
      }),
    ).toThrow(/AERA_OAUTH_STATE_SECRET/)
  })
})

describe('api: woocommerce one-click key', () => {
  it('is listed as not configured and refuses to start without configuration', async () => {
    const { call, owner, workspaceId } = await setup()
    const providers = await call<OAuthProvidersDto>(owner, 'GET', '/oauth/providers')
    expect(providers.body.providers.find((p) => p.id === 'woocommerce')).toEqual({
      id: 'woocommerce',
      configured: false,
      needsPortal: false,
      fields: ['siteUrl'],
    })
    const start = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/woocommerce/start`,
      { values: { siteUrl: 'https://shop.example.com' } },
    )
    expect(start.status).toBe(409)
    expect(start.body.error.code).toBe('OAUTH_NOT_CONFIGURED')
  })

  it('connects a store with a read-only key the store posts, never through the browser', async () => {
    const { api, call, user, owner, workspaceId } = await setup(OAUTH)
    const providers = await call<OAuthProvidersDto>(owner, 'GET', '/oauth/providers')
    expect(providers.body.providers.find((p) => p.id === 'woocommerce')?.configured).toBe(true)
    const bad = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/woocommerce/start`,
      { values: { siteUrl: 'http://shop.example.com' } },
    )
    expect(bad.status).toBe(422)
    expect(bad.body.error.fields).toEqual({ siteUrl: 'INVALID' })

    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/woocommerce/start`,
      { values: { siteUrl: 'https://shop.example.com/' } },
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://shop.example.com/wc-auth/v1/authorize')
    expect(url.searchParams.get('app_name')).toBe('AERA')
    expect(url.searchParams.get('scope')).toBe('read')
    expect(url.searchParams.get('callback_url')).toBe(OAUTH.woocommerce!.callbackUrl)
    const { state, back, keys } = approve(start.body.authorizeUrl)
    expect(back.origin + back.pathname).toBe(OAUTH.woocommerce!.returnUrl)
    expect(back.searchParams.get('code')).toBe('woocommerce')
    expect(back.searchParams.get('state')).toBe(state)

    // The store's post: a write key, a malformed key or a forged state is refused.
    for (const forged of [
      { ...keys, key_permissions: 'read_write' },
      { ...keys, consumer_key: 'ck_short' },
      { ...keys, consumer_secret: `cs_${'Z'.repeat(40)}` },
      { ...keys, user_id: `${state}x` },
    ])
      expect((await call(null, 'POST', '/sources/oauth/woocommerce/keys', forged)).status).not.toBe(
        200,
      )
    // A flood of forged posts cannot crowd out the real one.
    for (let i = 0; i < 150; i++)
      await call(null, 'POST', '/sources/oauth/woocommerce/keys', { ...keys, user_id: `x.${i}` })
    const posted = await call(null, 'POST', '/sources/oauth/woocommerce/keys', keys)
    expect(posted.status).toBe(200)
    expect(posted.text).not.toContain(KEY_SECRET)
    // One key per round-trip.
    expect((await call(null, 'POST', '/sources/oauth/woocommerce/keys', keys)).status).toBe(400)

    // The browser comes back; another user cannot complete it.
    const stranger = await call<ApiErrorDto>(
      await user(`stranger-${Math.random()}@woo.example`),
      'POST',
      '/sources/oauth/woocommerce/complete',
      { code: 'woocommerce', state, nonce: start.body.nonce },
    )
    expect(stranger.status).toBe(400)
    const done = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/woocommerce/complete',
      {
        code: 'woocommerce',
        state,
        nonce: start.body.nonce,
        params: { success: '1', user_id: state },
      },
    )
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(new RegExp(`${KEY}|${KEY_SECRET}`))
    expect(storeRequests.some((r) => r.url.pathname === '/wp-json/wc/v3/orders')).toBe(true)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection?.config?.['baseUrl']).toBe('https://shop.example.com/wp-json/wc/v3')
    expect(JSON.stringify(connection)).not.toContain(KEY_SECRET)

    // Single use.
    const again = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/woocommerce/complete', {
      code: 'woocommerce',
      state,
      nonce: start.body.nonce,
    })
    expect(again.status).toBe(502)
  })

  it('reports a declined approval and an expired state', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/woocommerce/start`,
      { values: { siteUrl: 'https://shop.example.com' } },
    )
    const { state, keys } = approve(start.body.authorizeUrl)
    const declined = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/woocommerce/complete', {
      code: 'woocommerce',
      state,
      nonce: start.body.nonce,
      params: { success: '0', user_id: state },
    })
    expect(declined.body.error.code).toBe('OAUTH_DENIED')

    const expired = signOAuthState(
      { v: 1, p: 'woocommerce', w: workspaceId, u: 'u', n: 'n', exp: clock - 1 },
      SECRET,
    )
    const late = await call<ApiErrorDto>(null, 'POST', '/sources/oauth/woocommerce/keys', {
      ...keys,
      user_id: expired,
    })
    expect(late.body.error.code).toBe('OAUTH_STATE_EXPIRED')
    // A state of another provider never carries a WooCommerce key.
    const amo = signOAuthState(
      { v: 1, p: 'amocrm', w: workspaceId, u: 'u', n: 'n2', exp: clock + 60_000 },
      SECRET,
    )
    const other = await call<ApiErrorDto>(null, 'POST', '/sources/oauth/woocommerce/keys', {
      ...keys,
      user_id: amo,
    })
    expect(other.body.error.code).toBe('OAUTH_STATE_INVALID')
    clock += 1
  })
})
