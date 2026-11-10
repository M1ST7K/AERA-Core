import { describe, expect, it } from 'vitest'
import {
  oauthCredentials,
  usableOAuthTokens,
  type ConnectorDefinition,
  type OAuthTokens,
} from '@aera/connector-sdk'
import { defineCapabilities, MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { IntegrationRuntime } from './runtime'

const NOW = new Date('2026-11-10T10:00:00.000Z')
const GRANT = 'ag_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const expired: OAuthTokens = {
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
  expiresAt: '2026-11-10T09:00:00.000Z',
}
const workspace = (id: string): Workspace => ({
  id, name: 'Token isolation', baseCurrency: 'RUB', timezone: 'UTC',
  locale: 'ru-RU', isDemo: false, entitlements: MVP_ENTITLEMENTS,
})
const connector = {
  key: 'rest-api', version: '1.0.0', categories: ['other'],
  capabilities: defineCapabilities({ products: true }),
} as unknown as ConnectorDefinition
const config = (grantId: string) => ({
  template: 'airtable', oauthGrantId: grantId,
  baseUrl: 'https://api.airtable.com/v0',
  auth: { kind: 'oauth2', client: 'airtable' },
})

describe('Airtable OAuth grant-bound refresh across table sources', () => {
  it('spends one rotating token only once for concurrent independent table syncs', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_grant'))
    const repo = await store.forWorkspace('ws_air_grant')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const first = await runtime.addConnection(repo, {
      connector, id: 'conn_table_a', displayName: 'Airtable / A',
      actorId: 'owner', credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const second = await runtime.addConnection(repo, {
      connector, id: 'conn_table_b', displayName: 'Airtable / B',
      actorId: 'owner', credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const spent = new Set<string>()
    const refreshes: string[] = []
    const refresh = async (token: string): Promise<OAuthTokens> => {
      refreshes.push(token)
      if (spent.has(token)) throw new Error('Airtable refresh token replay')
      spent.add(token)
      return {
        accessToken: 'new-access', refreshToken: 'new-refresh',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }
    }
    const [a, b] = await Promise.all([first, second].map((connection) =>
      usableOAuthTokens({
        key: connection.id, current: expired,
        store: runtime.credentialStore(repo, connection),
        now: () => NOW, refresh,
      }),
    ))
    expect(refreshes).toEqual(['old-refresh'])
    expect(a.refreshToken).toBe('new-refresh')
    expect(b.refreshToken).toBe('new-refresh')
    for (const source of [first, second]) {
      const saved = await runtime.vault.get(repo, {
        workspaceId: repo.workspaceId, connectionId: source.id,
      })
      expect(saved['accessToken']).toBe('new-access')
      expect(saved['refreshToken']).toBe('new-refresh')
    }
  })

  it('never resolves a same-ID grant from another workspace', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_x'))
    await store.createWorkspace(workspace('ws_air_y'))
    const x = await store.forWorkspace('ws_air_x')
    const y = await store.forWorkspace('ws_air_y')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const a = await runtime.addConnection(x, {
      connector, id: 'conn_x', displayName: 'A',
      actorId: 'owner', credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const b = await runtime.addConnection(y, {
      connector, id: 'conn_y', displayName: 'B',
      actorId: 'owner',
      credentials: oauthCredentials({
        accessToken: 'foreign-access', refreshToken: 'foreign-refresh',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }),
      config: config(GRANT),
    })
    expect((await runtime.credentialStore(x, a).load())['accessToken']).toBe('old-access')
    expect((await runtime.credentialStore(y, b).load())['accessToken']).toBe('foreign-access')
  })
})
