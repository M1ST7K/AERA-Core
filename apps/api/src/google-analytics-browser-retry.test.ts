import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type { AuthSessionDto, OAuthStartDto, WorkspaceSummaryDto } from '@aera/contracts'
import type {
  GoogleAnalyticsOAuthStatusDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { registerGoogleAnalyticsBrowserRoutes } from './google-analytics-browser'
import type { OAuthRuntimeConfig } from './oauth'

const NOW = new Date('2026-10-13T10:00:00.000Z')
const now = () => new Date(NOW)
const OAUTH: OAuthRuntimeConfig = {
  stateSecret: 's'.repeat(40),
  clients: {
    'google-analytics': {
      clientId: 'ga-client',
      clientSecret: 'ga-secret',
      redirectUri: 'https://api.aera-platform.ru/v1/oauth/callback/google-analytics',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      tokenRequest: 'form',
    },
  },
}

const response = (body: unknown, status = 200): JsonResponse => ({
  status,
  body,
  headers: {},
  bytes: JSON.stringify(body).length,
  durationMs: 1,
})

async function google(request: SafeRequest): Promise<JsonResponse> {
  if (request.url.host === 'oauth2.googleapis.com') {
    const form = new URLSearchParams(request.body)
    if (form.get('code') !== 'ga-browser-code') return response({ error: 'invalid_grant' }, 400)
    return response({
      access_token: 'ga-access',
      refresh_token: 'ga-refresh',
      expires_in: 3600,
      token_type: 'bearer',
    })
  }
  if (request.url.host === 'analyticsadmin.googleapis.com') {
    expect(request.headers.authorization).toBe('Bearer ga-access')
    return response({
      accountSummaries: [
        {
          account: 'accounts/10',
          displayName: 'AERA Account',
          propertySummaries: [
            {
              property: 'properties/111',
              displayName: 'AERA Website',
              propertyType: 'PROPERTY_TYPE_ORDINARY',
            },
          ],
        },
      ],
    })
  }
  if (request.url.host === 'analyticsdata.googleapis.com') {
    expect(request.headers.authorization).toBe('Bearer ga-access')
    return response({ rows: [], rowCount: 0 })
  }
  throw new Error(`unexpected host ${request.url.host}`)
}

async function setup(restTransport: (request: SafeRequest) => Promise<JsonResponse> = google) {
  const api = await bootstrapDemoApi({ now, oauth: OAUTH, restTransport })
  registerGoogleAnalyticsBrowserRoutes(api.app, {
    auth: api.auth,
    runtime: api.runtime,
    oauth: OAUTH,
    now,
  })
  const sessionResponse = await api.app.request('/v1/auth/demo-session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const session = (await sessionResponse.json()) as AuthSessionDto
  const headers = {
    authorization: `Bearer ${session.accessToken}`,
    'content-type': 'application/json',
  }
  const workspaceResponse = await api.app.request('/v1/workspaces', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'GA Browser Test',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      expectedBusinessSources: 2,
    }),
  })
  const workspace = (await workspaceResponse.json()) as WorkspaceSummaryDto
  return { api, headers, workspaceId: workspace.id }
}

async function startAndCallback(
  api: Awaited<ReturnType<typeof setup>>['api'],
  headers: Record<string, string>,
  workspaceId: string,
) {
  const startResponse = await api.app.request(
    `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/start`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ values: { currency: 'RUB', timezone: '+03:00' } }),
    },
  )
  expect(startResponse.status).toBe(200)
  const start = (await startResponse.json()) as OAuthStartDto
  const authorize = new URL(start.authorizeUrl)
  const state = authorize.searchParams.get('state')!
  const callback = await api.app.request(
    `/v1/oauth/callback/google-analytics?code=ga-browser-code&state=${encodeURIComponent(state)}`,
  )
  expect(callback.status).toBe(200)
  const html = await callback.text()
  expect(html).not.toMatch(/ga-browser-code|ga-access|ga-refresh|ga-secret/)
  return start
}

async function readStatus(
  api: Awaited<ReturnType<typeof setup>>['api'],
  headers: Record<string, string>,
  workspaceId: string,
  nonce: string,
) {
  const result = await api.app.request(
    `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${nonce}`,
    { headers },
  )
  return { response: result, body: (await result.json()) as GoogleAnalyticsOAuthStatusDto }
}

async function waitForReady(
  api: Awaited<ReturnType<typeof setup>>['api'],
  headers: Record<string, string>,
  workspaceId: string,
  nonce: string,
): Promise<Extract<GoogleAnalyticsOAuthStatusDto, { status: 'ready' }>> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    const { body } = await readStatus(api, headers, workspaceId, nonce)
    if (body.status === 'ready') return body
    if (body.status === 'error') throw new Error(body.code)
  }
  throw new Error('status did not become ready')
}

describe('Google Analytics desktop OAuth browser bridge', () => {
  it('keeps the code server-side and returns an idempotent safe discovery result', async () => {
    const { api, headers, workspaceId } = await setup()

    const pendingResponse = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${'a'.repeat(22)}`,
      { headers },
    )
    expect((await pendingResponse.json()) as GoogleAnalyticsOAuthStatusDto).toEqual({
      status: 'pending',
    })

    const start = await startAndCallback(api, headers, workspaceId)
    const firstPoll = await readStatus(api, headers, workspaceId, start.nonce)
    expect(firstPoll.response.status).toBe(200)
    expect(firstPoll.body).toEqual({ status: 'pending' })

    const status = await waitForReady(api, headers, workspaceId, start.nonce)
    expect(status.discovery.properties).toEqual([
      {
        accountId: '10',
        accountName: 'AERA Account',
        propertyId: '111',
        propertyName: 'AERA Website',
        propertyType: 'PROPERTY_TYPE_ORDINARY',
      },
    ])
    expect(JSON.stringify(status)).not.toMatch(/ga-browser-code|ga-access|ga-refresh|ga-secret/)

    // A lost HTTP response remains retryable without exchanging the one-time Google code again.
    const secondPoll = await readStatus(api, headers, workspaceId, start.nonce)
    expect(secondPoll.body).toEqual(status)

    const selectedResponse = await api.app.request('/v1/sources/oauth/google-analytics/select', {
      method: 'POST',
      headers,
      body: JSON.stringify({ selectionId: status.discovery.selectionId, propertyId: '111' }),
    })
    expect(selectedResponse.status).toBe(201)
    const selected = (await selectedResponse.json()) as GoogleAnalyticsSelectedDto
    expect(selected.source.providerKey).toBe('rest-api')
    expect(selected.source.displayName).toBe('GA4 · AERA Website · 111')
  })

  it('retries a pre-exchange provider failure without losing browser consent', async () => {
    let tokenAttempts = 0
    const flakyGoogle = async (request: SafeRequest) => {
      if (request.url.host === 'oauth2.googleapis.com' && tokenAttempts++ === 0)
        return response({ error: 'temporarily_unavailable' }, 503)
      return google(request)
    }
    const { api, headers, workspaceId } = await setup(flakyGoogle)
    const start = await startAndCallback(api, headers, workspaceId)

    expect((await readStatus(api, headers, workspaceId, start.nonce)).body).toEqual({
      status: 'pending',
    })
    const ready = await waitForReady(api, headers, workspaceId, start.nonce)
    expect(ready.discovery.properties[0]?.propertyId).toBe('111')
    expect(tokenAttempts).toBe(2)
  })

  it('rate-limits polling per authenticated user before repeated store reads', async () => {
    const { api, headers, workspaceId } = await setup()
    const nonce = 'b'.repeat(22)
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const { response, body } = await readStatus(api, headers, workspaceId, nonce)
      expect(response.status).toBe(200)
      expect(body).toEqual({ status: 'pending' })
    }
    const limited = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${nonce}`,
      { headers },
    )
    expect(limited.status).toBe(429)
  })

  it('rejects malformed polling nonces before looking up callback state', async () => {
    const { api, headers, workspaceId } = await setup()
    const result = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/not_a_valid_nonce!`,
      { headers },
    )
    expect(result.status).toBe(422)
  })
})
