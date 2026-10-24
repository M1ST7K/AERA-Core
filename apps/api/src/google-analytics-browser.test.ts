import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type { AuthSessionDto, OAuthStartDto, WorkspaceSummaryDto } from '@aera/contracts'
import type {
  GoogleAnalyticsOAuthStatusDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  registerGoogleAnalyticsBrowserRoutes,
  type GoogleAnalyticsOAuthTrace,
} from './google-analytics-browser'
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
            {
              property: 'properties/222',
              displayName: 'AERA Shop',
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

async function setup() {
  const api = await bootstrapDemoApi({ now, oauth: OAUTH, restTransport: google })
  const trace: GoogleAnalyticsOAuthTrace[] = []
  registerGoogleAnalyticsBrowserRoutes(api.app, {
    auth: api.auth,
    runtime: api.runtime,
    oauth: OAUTH,
    now,
    trace: (event) => trace.push(event),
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
  return { api, headers, workspaceId: workspace.id, trace }
}

async function pollReady(
  api: Awaited<ReturnType<typeof bootstrapDemoApi>>,
  headers: Record<string, string>,
  workspaceId: string,
  nonce: string,
): Promise<GoogleAnalyticsOAuthStatusDto> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${nonce}`,
      { headers },
    )
    const status = (await response.json()) as GoogleAnalyticsOAuthStatusDto
    if (status.status !== 'pending') return status
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('expected terminal OAuth status')
}

describe('Google Analytics desktop OAuth browser bridge', () => {
  it('keeps the code server-side and returns an idempotent safe discovery result', async () => {
    const { api, headers, workspaceId, trace } = await setup()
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

    const pendingResponse = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${start.nonce}`,
      { headers },
    )
    expect((await pendingResponse.json()) as GoogleAnalyticsOAuthStatusDto).toEqual({
      status: 'pending',
    })

    const callback = await api.app.request(
      `/v1/oauth/callback/google-analytics?code=ga-browser-code&state=${encodeURIComponent(state)}`,
    )
    expect(callback.status).toBe(200)
    expect(callback.headers.get('cache-control')).toBe('no-store')
    expect(callback.headers.get('pragma')).toBe('no-cache')
    expect(callback.headers.get('referrer-policy')).toBe('no-referrer')
    expect(callback.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    const html = await callback.text()
    expect(html).toContain('Доступ Google подтверждён')
    expect(html).toContain('window.opener.focus()')
    expect(html).toContain('window.close()')
    expect(html).not.toContain('Google Analytics подключён')
    expect(html).not.toMatch(/ga-browser-code|ga-access|ga-refresh|ga-secret/)

    const firstPoll = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${start.nonce}`,
      { headers },
    )
    expect((await firstPoll.json()) as GoogleAnalyticsOAuthStatusDto).toEqual({ status: 'pending' })

    const status = await pollReady(api, headers, workspaceId, start.nonce)
    expect(status.status).toBe('ready')
    if (status.status !== 'ready') throw new Error('expected ready')
    expect(status.discovery.properties).toEqual([
      {
        accountId: '10',
        accountName: 'AERA Account',
        propertyId: '222',
        propertyName: 'AERA Shop',
        propertyType: 'PROPERTY_TYPE_ORDINARY',
      },
      {
        accountId: '10',
        accountName: 'AERA Account',
        propertyId: '111',
        propertyName: 'AERA Website',
        propertyType: 'PROPERTY_TYPE_ORDINARY',
      },
    ])
    expect(JSON.stringify(status)).not.toMatch(/ga-browser-code|ga-access|ga-refresh|ga-secret/)
    expect(trace.some((event) => event.phase === 'poll' && event.outcome === 'ready')).toBe(true)

    const secondPoll = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${start.nonce}`,
      { headers },
    )
    const repeated = (await secondPoll.json()) as GoogleAnalyticsOAuthStatusDto
    expect(repeated).toEqual(status)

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

  it('reconnects by new consent onto the same source and offers only its property', async () => {
    const { api, headers, workspaceId } = await setup()
    const consent = async (body: Record<string, unknown>) => {
      const startResponse = await api.app.request(
        `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/start`,
        { method: 'POST', headers, body: JSON.stringify(body) },
      )
      expect(startResponse.status).toBe(200)
      const start = (await startResponse.json()) as OAuthStartDto
      const state = new URL(start.authorizeUrl).searchParams.get('state')!
      await api.app.request(
        `/v1/oauth/callback/google-analytics?code=ga-browser-code&state=${encodeURIComponent(state)}`,
      )
      const status = await pollReady(api, headers, workspaceId, start.nonce)
      if (status.status !== 'ready')
        throw new Error(`expected ready, got ${JSON.stringify(status)}`)
      return status.discovery
    }
    const select = async (selectionId: string, propertyId: string) => {
      const response = await api.app.request('/v1/sources/oauth/google-analytics/select', {
        method: 'POST',
        headers,
        body: JSON.stringify({ selectionId, propertyId }),
      })
      return {
        status: response.status,
        body: (await response.json()) as GoogleAnalyticsSelectedDto,
      }
    }
    const values = { currency: 'RUB', timezone: '+03:00' }
    const first = await consent({ values })
    const created = await select(first.selectionId, '222')
    expect(created.status).toBe(201)
    const sourceId = created.body.source.id
    await api.syncIdle()
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const count = (await repo.listConnections()).length

    const again = await consent({ values, connectionId: sourceId })
    expect(again.properties.map((property) => property.propertyId)).toEqual(['222'])
    const reconnected = await select(again.selectionId, '222')
    expect(reconnected.status).toBe(201)
    expect(reconnected.body.source.id).toBe(sourceId)
    expect((await repo.listConnections()).length).toBe(count)
    expect(
      (await repo.listAudit()).some(
        (entry) => entry.action === 'credential_changed' && entry.targetId === sourceId,
      ),
    ).toBe(true)
  })

  it('adds GA4 again after removal when all business slots had been occupied', async () => {
    const { api, headers, workspaceId } = await setup()
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const selectNew = async () => {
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
      const state = new URL(start.authorizeUrl).searchParams.get('state')!
      await api.app.request(
        `/v1/oauth/callback/google-analytics?code=ga-browser-code&state=${encodeURIComponent(state)}`,
      )
      const status = await pollReady(api, headers, workspaceId, start.nonce)
      if (status.status !== 'ready') throw new Error('Expected GA4 property discovery')
      const response = await api.app.request('/v1/sources/oauth/google-analytics/select', {
        method: 'POST',
        headers,
        body: JSON.stringify({ selectionId: status.discovery.selectionId, propertyId: '111' }),
      })
      expect(response.status).toBe(201)
      await api.syncIdle()
      return (await response.json()) as GoogleAnalyticsSelectedDto
    }
    const max = (await repo.getWorkspace()).entitlements.maxBusinessConnections
    const first = await selectNew()
    for (let i = 1; i < max; i++) await selectNew()
    const removed = await api.app.request(
      `/v1/workspaces/${workspaceId}/connections/${first.source.id}`,
      { method: 'DELETE', headers },
    )
    expect(removed.status).toBe(204)
    const replacement = await selectNew()
    expect(replacement.source.id).not.toBe(first.source.id)
    expect((await repo.getConnection(first.source.id))?.health.status).toBe('disconnected')
    expect(
      (await repo.listConnections()).filter((row) => row.health.status !== 'disconnected'),
    ).toHaveLength(max)
  })

  it('rate-limits abusive polling without weakening nonce validation', async () => {
    const { api, headers, workspaceId } = await setup()
    const nonce = 'a'.repeat(24)
    for (let index = 0; index < 60; index += 1) {
      const response = await api.app.request(
        `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${nonce}`,
        { headers },
      )
      expect(response.status).toBe(200)
    }
    const limited = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/${nonce}`,
      { headers },
    )
    expect(limited.status).toBe(429)

    const malformed = await api.app.request(
      `/v1/workspaces/${workspaceId}/sources/oauth/google-analytics/status/not_a_valid_nonce!`,
      { headers },
    )
    expect(malformed.status).toBe(422)
  })
})
