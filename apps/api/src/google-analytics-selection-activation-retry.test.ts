import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type { AuthSessionDto, OAuthStartDto, WorkspaceSummaryDto } from '@aera/contracts'
import type {
  GoogleAnalyticsDiscoveryDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'
import { expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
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

it('releases the same GA4 selection after activation fails post-probe', async () => {
  let dataApiAttempts = 0
  const transport = async (request: SafeRequest): Promise<JsonResponse> => {
    if (request.url.host === 'oauth2.googleapis.com')
      return response({
        access_token: 'ga-access',
        refresh_token: 'ga-refresh',
        expires_in: 3600,
        token_type: 'bearer',
      })
    if (request.url.host === 'analyticsadmin.googleapis.com')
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
    if (request.url.host === 'analyticsdata.googleapis.com') {
      dataApiAttempts += 1
      return response({ rows: [], rowCount: 0 })
    }
    throw new Error(`unexpected host ${request.url.host}`)
  }

  const api = await bootstrapDemoApi({ now, oauth: OAUTH, restTransport: transport })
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
      name: 'GA Activation Retry',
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
  const selectionBody = JSON.stringify({ selectionId: discovery.selectionId, propertyId: '111' })

  const addConnection = api.runtime.addConnection.bind(api.runtime)
  let activationAttempts = 0
  api.runtime.addConnection = async (...args) => {
    activationAttempts += 1
    if (activationAttempts === 1) throw new Error('transient activation failure')
    return addConnection(...args)
  }

  const firstSelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(firstSelection.status).toBe(500)
  expect(dataApiAttempts).toBe(1)
  expect(activationAttempts).toBe(1)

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
  expect(activationAttempts).toBe(2)

  await api.syncIdle()
  expect(dataApiAttempts).toBeGreaterThan(2)

  const thirdSelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(thirdSelection.status).toBe(400)
})

it('resumes the persisted GA4 connection when initial sync enqueue fails', async () => {
  let dataApiAttempts = 0
  const transport = async (request: SafeRequest): Promise<JsonResponse> => {
    if (request.url.host === 'oauth2.googleapis.com')
      return response({
        access_token: 'ga-access',
        refresh_token: 'ga-refresh',
        expires_in: 3600,
        token_type: 'bearer',
      })
    if (request.url.host === 'analyticsadmin.googleapis.com')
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
    if (request.url.host === 'analyticsdata.googleapis.com') {
      dataApiAttempts += 1
      return response({ rows: [], rowCount: 0 })
    }
    throw new Error(`unexpected host ${request.url.host}`)
  }

  const api = await bootstrapDemoApi({ now, oauth: OAUTH, restTransport: transport })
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
      name: 'GA Enqueue Retry',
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
  const selectionBody = JSON.stringify({ selectionId: discovery.selectionId, propertyId: '111' })

  const store = api.runtime.store
  const originalForWorkspace = store.forWorkspace.bind(store)
  const repo = await originalForWorkspace(workspace.id)
  store.forWorkspace = async (workspaceId) =>
    workspaceId === workspace.id ? repo : originalForWorkspace(workspaceId)

  const insertSyncJobUnlessPending = repo.insertSyncJobUnlessPending.bind(repo)
  let enqueueAttempts = 0
  repo.insertSyncJobUnlessPending = async (job) => {
    enqueueAttempts += 1
    if (enqueueAttempts === 1) throw new Error('transient initial enqueue failure')
    return insertSyncJobUnlessPending(job)
  }

  const addConnection = api.runtime.addConnection.bind(api.runtime)
  let addConnectionAttempts = 0
  api.runtime.addConnection = async (...args) => {
    addConnectionAttempts += 1
    return addConnection(...args)
  }

  const firstSelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(firstSelection.status).toBe(500)
  expect(dataApiAttempts).toBe(1)
  expect(addConnectionAttempts).toBe(1)
  expect(enqueueAttempts).toBe(1)
  const [persisted] = await repo.listConnections()
  expect(persisted?.id).toBe(`conn_ga4_${discovery.selectionId}`)
  expect(await repo.listSyncJobs(persisted!.id)).toEqual([])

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
  expect(addConnectionAttempts).toBe(1)
  expect(enqueueAttempts).toBe(2)

  const connections = await repo.listConnections()
  expect(connections).toHaveLength(1)
  expect(connections[0]?.id).toBe(persisted!.id)
  const jobs = await repo.listSyncJobs(persisted!.id)
  expect(jobs).toHaveLength(1)
  expect(jobs[0]?.kind).toBe('initial')
  expect(jobs[0]?.state).toBe('queued')
  expect(
    (await repo.listAudit()).filter(
      (entry) => entry.action === 'connection_created' && entry.targetId === persisted!.id,
    ),
  ).toHaveLength(1)

  await api.syncIdle()
  expect(dataApiAttempts).toBeGreaterThan(2)

  const thirdSelection = await api.app.request('/v1/sources/oauth/google-analytics/select', {
    method: 'POST',
    headers,
    body: selectionBody,
  })
  expect(thirdSelection.status).toBe(400)
})
