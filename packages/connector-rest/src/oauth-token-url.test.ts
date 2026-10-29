import { describe, expect, it } from 'vitest'
import type { CredentialStore } from '@aera/connector-sdk'
import { createRestClient } from './connector'
import type { RestConfig } from './config'
import type { RestTransport } from './connector'

const NOW = new Date('2026-10-15T10:00:00.000Z')
const EU_TOKEN_URL = 'https://accounts.zoho.eu/oauth/v2/token'
const US_TOKEN_URL = 'https://accounts.zoho.com/oauth/v2/token'

const config: RestConfig = {
  baseUrl: 'https://www.zohoapis.eu/crm/v8',
  auth: { kind: 'oauth2', client: 'zoho_crm' },
  staticHeaders: {},
  resources: [
    {
      key: 'deals',
      entityType: 'opportunity',
      path: '/Deals',
      query: {},
      responseRoot: 'data',
      pagination: { kind: 'none' },
      pageSize: 100,
      timeoutMs: 15_000,
      idPath: 'id',
    },
  ],
}

const expiredCredentials = (tokenUrl = EU_TOKEN_URL) => ({
  accessToken: 'expired-access',
  refreshToken: 'refresh-token',
  expiresAt: '2026-10-15T09:00:00.000Z',
  oauthTokenUrl: tokenUrl,
})

describe('OAuth per-connection refresh endpoint', () => {
  it('refreshes through the persisted allowlisted Zoho DC and preserves it in the vault', async () => {
    let stored: Record<string, string> = expiredCredentials()
    const requests: string[] = []
    const store: CredentialStore = {
      load: async () => stored,
      save: async (credentials) => {
        stored = { ...credentials }
      },
    }
    const transport: RestTransport = async (request) => {
      requests.push(request.url.toString())
      if (request.url.toString() === EU_TOKEN_URL) {
        expect(request.method).toBe('POST')
        expect(request.body).toContain('grant_type=refresh_token')
        return {
          status: 200,
          headers: {},
          body: {
            access_token: 'rotated-access',
            refresh_token: 'rotated-refresh',
            expires_in: 3600,
          },
          bytes: 0,
          durationMs: 0,
        }
      }
      expect(request.url.origin).toBe('https://www.zohoapis.eu')
      expect(request.headers.authorization).toBe('Bearer rotated-access')
      return { status: 200, headers: {}, body: { data: [] }, bytes: 0, durationMs: 0 }
    }

    const client = createRestClient({
      config,
      transport,
      now: () => NOW,
      oauthClients: {
        zoho_crm: {
          clientId: 'client',
          clientSecret: 'secret',
          redirectUri: 'https://aera.example/oauth/callback',
          tokenUrl: US_TOKEN_URL,
          tokenUrls: [EU_TOKEN_URL],
          tokenRequest: 'form',
        },
      },
    })

    await client.fetchPage(config.resources[0]!, expiredCredentials(), null, undefined, NOW, {
      key: 'workspace:connection',
      store,
    })

    expect(requests[0]).toBe(EU_TOKEN_URL)
    expect(requests).not.toContain(US_TOKEN_URL)
    expect(stored.oauthTokenUrl).toBe(EU_TOKEN_URL)
    expect(stored.accessToken).toBe('rotated-access')
    expect(stored.refreshToken).toBe('rotated-refresh')
  })

  it('rejects a tampered persisted token endpoint before any HTTP request', async () => {
    const tampered = expiredCredentials('https://evil.example/oauth/v2/token')
    let calls = 0
    const store: CredentialStore = {
      load: async () => tampered,
      save: async () => {
        throw new Error('must not save')
      },
    }
    const transport: RestTransport = async () => {
      calls += 1
      return { status: 500, headers: {}, body: null, bytes: 0, durationMs: 0 }
    }
    const client = createRestClient({
      config,
      transport,
      now: () => NOW,
      oauthClients: {
        zoho_crm: {
          clientId: 'client',
          clientSecret: 'secret',
          redirectUri: 'https://aera.example/oauth/callback',
          tokenUrl: US_TOKEN_URL,
          tokenUrls: [EU_TOKEN_URL],
          tokenRequest: 'form',
        },
      },
    })

    await expect(
      client.fetchPage(config.resources[0]!, tampered, null, undefined, NOW, {
        key: 'workspace:tampered',
        store,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_EXPIRED' })
    expect(calls).toBe(0)
  })
})
