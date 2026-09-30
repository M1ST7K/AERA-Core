import { MVP_ENTITLEMENTS, NO_CAPABILITIES } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { MemoryTenantStore, WorkspaceNotFoundError } from './repository'

describe('resolved CRM entitlement limit', () => {
  it('can exceed the legacy workspace fallback while preserving atomic slot enforcement', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id: 'ent_limit_ws',
      name: 'Entitlement Limit',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    })
    const repo = await store.forWorkspace('ent_limit_ws')
    const at = '2026-09-29T12:00:00.000Z'

    const add = (index: number) =>
      repo.createConnectionBundle({
        maxBusinessConnections: 5,
        connection: {
          id: `conn_${index}`,
          workspaceId: 'ent_limit_ws',
          kind: 'business',
          position: index,
          providerKey: 'test',
          providerVersion: '1',
          displayName: `CRM ${index}`,
          accountDescriptor: `CRM ${index}`,
          category: 'crm',
          capabilities: NO_CAPABILITIES,
          health: { status: 'syncing', errorCount: 0 },
          createdAt: at,
        },
        credential: {
          workspaceId: 'ent_limit_ws',
          connectionId: `conn_${index}`,
          providerKey: 'test',
          iv: 'iv',
          tag: 'tag',
          ciphertext: 'ciphertext',
          keyVersion: 1,
          createdAt: at,
          rotatedAt: null,
          expiresAt: null,
        },
        audit: {
          id: `audit_${index}`,
          actorId: 'user_1',
          action: 'connection_created',
          targetType: 'connection',
          targetId: `conn_${index}`,
          at,
          details: {},
        },
      })

    for (let index = 1; index <= 5; index += 1) await add(index)
    expect(
      (await repo.listConnections()).filter((connection) => connection.kind === 'business'),
    ).toHaveLength(5)
    await expect(add(6)).rejects.toThrow(/Business source limit reached/)
  })
})


describe('workspace lifecycle invariants', () => {
  it('keeps deleted workspace status terminal', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id: 'terminal_status_ws',
      name: 'Terminal Status',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    })

    expect(await store.setWorkspaceStatus('terminal_status_ws', 'deleted')).toMatchObject({
      status: 'deleted',
    })
    expect(await store.setWorkspaceStatus('terminal_status_ws', 'active')).toBeUndefined()
    expect(await (await store.forWorkspace('terminal_status_ws')).getWorkspace()).toMatchObject({
      status: 'deleted',
    })
  })

  it('returns a typed workspace absence', async () => {
    const store = new MemoryTenantStore()
    await expect(store.forWorkspace('missing_workspace')).rejects.toBeInstanceOf(
      WorkspaceNotFoundError,
    )
  })

})
