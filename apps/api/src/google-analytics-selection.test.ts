import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type { AuthSessionDto, OAuthStartDto, WorkspaceSummaryDto } from '@aera/contracts'
import type {
  GoogleAnalyticsDiscoveryDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  GOOGLE_ANALYTICS_SELECTION_TTL_MS,
  PendingGoogleAnalyticsSelections,
  type OAuthRuntimeConfig,
} from './oauth'

const at = new Date('2026-10-13T10:00:00.000Z')

function grant() {
  return {
    workspaceId: 'ws_1',
    userId: 'user_1',
    values: { currency: 'RUB' },
    credentials: { accessToken: 'access', refreshToken: 'refresh', expiresAt: 'x' },
    properties: [
      {
        accountId: '10',
        accountName: 'Account',
        propertyId: '111',
        propertyName: 'Website',
        propertyType: null,
      },
    ],
  }
}

describe('Google Analytics selection reservation lifecycle', () => {
  it('releases a failed activation reservation so the same selection can be retried', () => {
    const selections = new PendingGoogleAnalyticsSelections()
    const created = selections.create(grant(), at)

    expect(selections.reserve(created.selectionId, 'user_1', '111', at)?.workspaceId).toBe('ws_1')
    expect(selections.reserve(created.selectionId, 'user_1', '111', at)).toBeNull()
    expect(selections.release(created.selectionId, 'user_1')).toBe(true)

    expect(selections.reserve(created.selectionId, 'user_1', '111', at)?.workspaceId).toBe('ws_1')
    expect(selections.commit(created.selectionId, 'user_1')).toBe(true)
    expect(selections.peek(created.selectionId, 'user_1', at)).toBeNull()
  })

  it('cannot be reserved by another user, for another property, or after expiry', () => {
    const selections = new PendingGoogleAnalyticsSelections()
    const created = selections.create(grant(), at)

    expect(selections.reserve(created.selectionId, 'user_2', '111', at)).toBeNull()
    expect(selections.reserve(created.selectionId, 'user_1', '999', at)).toBeNull()
    expect(
      selections.reserve(
        created.selectionId,
        'user_1',
        '111',
        new Date(at.getTime() + GOOGLE_ANALYTICS_SELECTION_TTL_MS),
      ),
    ).toBeNull()
  })
})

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

const jsonResponse = (body: unknown, status = 200): JsonResponse => ({
  status,
  body,
  headers: {},
  bytes: JSON.stringify(body).length,
  durationMs: 1,
})

it('reuses the same selectionId after a transient pre-activation Data API failure', async () => {
  let dataApiAttempts = 0
  const transport = async (request: SafeRequest): Promise<JsonResponse> => {
    if (request.url.host === 'oauth2.googleapis.com')
      return jsonResponse({
        access_token: 'ga-access',
        refresh_token: 'ga-refresh',
        expires_in: 3600,
        token_type: 'bearer',
      })
    if (request.url.host === 'analyticsadmin.googleapis.com')
      return jsonResponse({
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
    if (request.url.host === 'analyticsdata.googleapis.com') {
      dataApiAttempts += 1
      if (dataApiAttempts === 1) return jsonResponse({ error: 'temporarily_unavailable' }, 503)
      return jsonResponse({ rows: [], rowCount: 0 })
    }
    throw new Error(`unexpected host ${request.url.host}`)
  }

  const api = await bootstrapDemoApi({ now: () => new Date(at), oauth: OAUTH, restTransport: transport })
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
      name: 'GA Selection Retry',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      expectedBusinessSources: 2,
    }),
  })
  const workspace = (await workspaceResponse.json()) as WorkspaceSummaryDto

  const startResponse = await api.app.request(
    `/v1/workspaces/${workspace.id}/sources/oauth/google-analytics/start`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ values: { currency: 'RUB', timezone: '+03:00' } }),
    },
  )
  expect(startResponse.status).toBe(200)
  const start = (await startResponse.json()) as OAuthStartDto
  const state = new URL(start.authorizeUrl).searchParams.get('state')!

  const discoveryResponse = await api.app.request('/v1/sources/oauth/google-analytics/discover', {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: 'ga-code', state, nonce: start.nonce }),
  })
  expect(discoveryResponse.status).toBe(200)
  const discovery = (await discoveryResponse.json()) as GoogleAnalyticsDiscoveryDto

  const selectionBody = JSON.stringify({
    selectionId: discovery.selectionId,
    propertyId: '111',
  })
  const firstSelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(firstSelection.status).toBeGreaterThanOrEqual(400)
  expect(dataApiAttempts).toBe(1)

  const retrySelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(retrySelection.status).toBe(201)
  const selected = (await retrySelection.json()) as GoogleAnalyticsSelectedDto
  expect(selected.workspaceId).toBe(workspace.id)
  expect(selected.source.displayName).toBe('GA4 · AERA Website · 111')
  expect(dataApiAttempts).toBe(2)

  const replaySelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(replaySelection.status).toBe(400)
})
