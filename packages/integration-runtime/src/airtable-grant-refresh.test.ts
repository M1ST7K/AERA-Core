import { describe, expect, it, vi } from 'vitest'
import {
  oauthCredentials,
  usableOAuthTokens,
  type ConnectorDefinition,
  type OAuthTokens,
} from '@aera/connector-sdk'
import { defineCapabilities, MVP_ENTITLEMENTS, type Connection, type Workspace } from '@aera/domain'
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
  id,
  name: 'Token isolation',
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
})
const connector = {
  key: 'rest-api',
  version: '1.0.0',
  categories: ['other'],
  capabilities: defineCapabilities({ products: true }),
} as unknown as ConnectorDefinition
const config = (grantId: string) => ({
  template: 'airtable',
  oauthGrantId: grantId,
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
      connector,
      id: 'conn_table_a',
      displayName: 'Airtable / A',
      actorId: 'owner',
      credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const second = await runtime.addConnection(repo, {
      connector,
      id: 'conn_table_b',
      displayName: 'Airtable / B',
      actorId: 'owner',
      credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const spent = new Set<string>()
    const refreshes: string[] = []
    const refresh = async (token: string): Promise<OAuthTokens> => {
      refreshes.push(token)
      if (spent.has(token)) throw new Error('Airtable refresh token replay')
      spent.add(token)
      return {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }
    }
    const [a, b] = await Promise.all(
      [first, second].map((connection) =>
        usableOAuthTokens({
          key: connection.id,
          current: expired,
          store: runtime.credentialStore(repo, connection),
          now: () => NOW,
          refresh,
        }),
      ),
    )
    expect(refreshes).toEqual(['old-refresh'])
    expect(a?.refreshToken).toBe('new-refresh')
    expect(b?.refreshToken).toBe('new-refresh')
    for (const source of [first, second]) {
      const saved = await runtime.credentialStore(repo, source).load()
      expect(saved['accessToken']).toBe('new-access')
      expect(saved['refreshToken']).toBe('new-refresh')
    }
    // No sibling token writes are needed to resolve the same grant.
    expect(
      (
        await runtime.vault.get(repo, {
          workspaceId: repo.workspaceId,
          connectionId: second.id,
        })
      )['refreshToken'],
    ).toBe('old-refresh')
  })

  it('disconnects one table under the grant lock without leaving a stale vault entry', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_remove'))
    const repo = await store.forWorkspace('ws_air_remove')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const first = await runtime.addConnection(repo, {
      connector,
      id: 'conn_rm_a',
      displayName: 'A',
      actorId: 'owner',
      credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const second = await runtime.addConnection(repo, {
      connector,
      id: 'conn_rm_b',
      displayName: 'B',
      actorId: 'owner',
      credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    await usableOAuthTokens({
      key: first.id,
      current: expired,
      store: runtime.credentialStore(repo, first),
      now: () => NOW,
      refresh: async () => ({
        accessToken: 'handoff-access',
        refreshToken: 'handoff-refresh',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }),
    })
    await runtime.removeConnection(repo, first.id, 'owner')
    expect(
      await runtime.vault.raw(repo, {
        workspaceId: repo.workspaceId,
        connectionId: first.id,
      }),
    ).toBeUndefined()
    expect((await repo.getConnection(first.id))?.health.status).toBe('disconnected')
    expect((await runtime.credentialStore(repo, second).load())['refreshToken']).toBe(
      'handoff-refresh',
    )
  })

  it('never resolves a same-ID grant from another workspace', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_x'))
    await store.createWorkspace(workspace('ws_air_y'))
    const x = await store.forWorkspace('ws_air_x')
    const y = await store.forWorkspace('ws_air_y')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const a = await runtime.addConnection(x, {
      connector,
      id: 'conn_x',
      displayName: 'A',
      actorId: 'owner',
      credentials: oauthCredentials(expired),
      config: config(GRANT),
    })
    const b = await runtime.addConnection(y, {
      connector,
      id: 'conn_y',
      displayName: 'B',
      actorId: 'owner',
      credentials: oauthCredentials({
        accessToken: 'foreign-access',
        refreshToken: 'foreign-refresh',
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
      connector,
      id: 'late_a',
      actorId: 'owner',
      displayName: 'A',
      config: config(GRANT),
      credentials: oauthCredentials(expired),
    })
    const rotated = await usableOAuthTokens({
      key: first.id,
      current: expired,
      store: runtime.credentialStore(repo, first),
      now: () => NOW,
      refresh: async () => ({
        accessToken: 'rotated-access',
        refreshToken: 'rotated-refresh',
        expiresAt: '2026-11-10T12:00:00.000Z',
      }),
    })
    expect(rotated.refreshToken).toBe('rotated-refresh')
    // B was provisioned from the original OAuth callback after A refreshed.
    const second = await runtime.addConnection(repo, {
      connector,
      id: 'late_b',
      actorId: 'owner',
      displayName: 'B',
      config: config(GRANT),
      credentials: oauthCredentials(expired),
    })
    const selected = await runtime.credentialStore(repo, second).load()
    expect(selected['accessToken']).toBe('rotated-access')
    expect(selected['refreshToken']).toBe('rotated-refresh')
  })

  it('does not write to sibling vault entries when rotating the token family', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_no_fanout'))
    const repo = await store.forWorkspace('ws_air_no_fanout')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const first = await runtime.addConnection(repo, {
      connector,
      id: 'keeper_a',
      actorId: 'owner',
      displayName: 'A',
      config: config(GRANT),
      credentials: oauthCredentials(expired),
    })
    const second = await runtime.addConnection(repo, {
      connector,
      id: 'keeper_b',
      actorId: 'owner',
      displayName: 'B',
      config: config(GRANT),
      credentials: oauthCredentials(expired),
    })
    const originalPut = runtime.vault.put.bind(runtime.vault)
    const spy = vi
      .spyOn(runtime.vault, 'put')
      .mockImplementation(async (targetRepo, ref, credentials, at) => {
        if (ref.connectionId === second.id) throw new Error('Unexpected sibling credential write')
        return originalPut(targetRepo, ref, credentials, at)
      })
    let calls = 0
    try {
      const updated = await usableOAuthTokens({
        key: first.id,
        current: expired,
        store: runtime.credentialStore(repo, first),
        now: () => NOW,
        refresh: async () => {
          calls += 1
          return {
            accessToken: 'after-refresh',
            refreshToken: 'rotated-once',
            expiresAt: '2026-11-10T12:00:00.000Z',
          }
        },
      })
      expect(updated.refreshToken).toBe('rotated-once')
    } finally {
      spy.mockRestore()
    }
    expect(calls).toBe(1)
    expect((await runtime.credentialStore(repo, second).load())['refreshToken']).toBe(
      'rotated-once',
    )
    expect(
      (
        await runtime.vault.get(repo, {
          workspaceId: repo.workspaceId,
          connectionId: second.id,
        })
      )['refreshToken'],
    ).toBe('old-refresh')
  })

  it('uses one token across 45 table sources without a per-grant cardinality limit', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_air_many'))
    const repo = await store.forWorkspace('ws_air_many')
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    const sources: Connection[] = []
    for (let i = 0; i < 45; i++) {
      sources.push(
        await runtime.addConnection(repo, {
          connector,
          kind: 'auxiliary',
          id: 'conn_many_' + String(i).padStart(3, '0'),
          actorId: 'owner',
          displayName: 'Synthetic Airtable table',
          config: config(GRANT),
          credentials: oauthCredentials(expired),
        }),
      )
    }
    let calls = 0
    await Promise.all(
      [sources[0]!, sources[44]!].map((source) =>
        usableOAuthTokens({
          key: source.id,
          current: expired,
          store: runtime.credentialStore(repo, source),
          now: () => NOW,
          refresh: async () => {
            calls += 1
            return {
              accessToken: 'many-access',
              refreshToken: 'many-refresh',
              expiresAt: '2026-11-10T12:00:00.000Z',
            }
          },
        }),
      ),
    )
    expect(calls).toBe(1)
    for (const source of sources) {
      const tokens = await runtime.credentialStore(repo, source).load()
      expect(tokens['refreshToken']).toBe('many-refresh')
    }
  })
})
