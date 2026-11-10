import { describe, expect, it, vi } from 'vitest'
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

  it('disconnects one table under the grant lock without leaving a stale vault entry', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_remove'))
    const repo = await store.forWorkspace('ws_air_remove')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const first = await runtime.addConnection(repo, {
      connector, id: 'conn_rm_a', displayName: 'A',
      actorId: 'owner', credentials: oauthCredentials(expired), config: config(GRANT),
    })
    const second = await runtime.addConnection(repo, {
      connector, id: 'conn_rm_b', displayName: 'B',
      actorId: 'owner', credentials: oauthCredentials(expired), config: config(GRANT),
    })
    await runtime.removeConnection(repo, first.id, 'owner')
    expect(await runtime.vault.raw(repo, {
      workspaceId: repo.workspaceId, connectionId: first.id,
    })).toBeUndefined()
    expect((await repo.getConnection(first.id))?.health.status).toBe('disconnected')
    expect((await runtime.credentialStore(repo, second).load())['refreshToken']).toBe('old-refresh')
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


describe('Airtable grant refresh crash and membership safety', () => {
  it('prefers the rotated token when a new sibling still holds an original grant token', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_late'))
    const repo = await store.forWorkspace('ws_air_late')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const first = await runtime.addConnection(repo, {
      connector, id: 'late_a', actorId: 'owner', displayName: 'A',
      config: config(GRANT), credentials: oauthCredentials(expired),
    })
    const rotated = await usableOAuthTokens({
      key: first.id, current: expired,
      store: runtime.credentialStore(repo, first), now: () => NOW,
      refresh: async () => ({
        accessToken: 'rotated-access', refreshToken: 'rotated-refresh',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }),
    })
    expect(rotated.refreshToken).toBe('rotated-refresh')
    // B was provisioned from the original OAuth callback after A refreshed.
    const second = await runtime.addConnection(repo, {
      connector, id: 'late_b', actorId: 'owner', displayName: 'B',
      config: config(GRANT), credentials: oauthCredentials(expired),
    })
    const selected = await runtime.credentialStore(repo, second).load()
    expect(selected['accessToken']).toBe('rotated-access')
    expect(selected['refreshToken']).toBe('rotated-refresh')
  })

  it('recovers from a partially written rotating token without replaying the spent token', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_crash'))
    const repo = await store.forWorkspace('ws_air_crash')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const first = await runtime.addConnection(repo, {
      connector, id: 'crash_a', actorId: 'owner', displayName: 'A',
      config: config(GRANT), credentials: oauthCredentials(expired),
    })
    const second = await runtime.addConnection(repo, {
      connector, id: 'crash_b', actorId: 'owner', displayName: 'B',
      config: config(GRANT), credentials: oauthCredentials(expired),
    })
    const originalPut = runtime.vault.put.bind(runtime.vault)
    let failSecond = true
    const spy = vi.spyOn(runtime.vault, 'put').mockImplementation(
      async (targetRepo, ref, credentials, at) => {
        if (ref.connectionId === second.id && failSecond) {
          failSecond = false
          throw new Error('Simulated crash after the first vault rotation')
        }
        return originalPut(targetRepo, ref, credentials, at)
      },
    )
    let calls = 0
    const refresh = async (): Promise<OAuthTokens> => {
      calls += 1
      return {
        accessToken: 'after-crash', refreshToken: 'rotated-once',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }
    }
    try {
      await expect(usableOAuthTokens({
        key: first.id, current: expired,
        store: runtime.credentialStore(repo, first),
        now: () => NOW, refresh,
      })).rejects.toThrow('Simulated crash')
    } finally {
      spy.mockRestore()
    }
    expect(calls).toBe(1)
    // The rotated entry was committed before the sibling fanout failed.
    expect((await runtime.credentialStore(repo, second).load())['refreshToken']).toBe('rotated-once')
    const recovered = await usableOAuthTokens({
      key: second.id, current: expired,
      store: runtime.credentialStore(repo, second),
      now: () => NOW, refresh,
    })
    expect(recovered.refreshToken).toBe('rotated-once')
    expect(calls).toBe(1)
  })
})
