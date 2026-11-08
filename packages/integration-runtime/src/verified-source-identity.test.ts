import { buildDemoDataset, createMockCrmConnector } from '@aera/connector-mock'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { IntegrationRuntime } from './runtime'
import { CredentialVault } from './vault'

describe.each(['memory', 'pglite'] as const)('verified source identity: %s', (kind) => {
  it('prevents parallel duplicate grants without blocking different datasets, tenants or disconnected history', async () => {
    const pg = kind === 'pglite' ? await createPgliteDb() : null
    try {
      const store = pg ? new DrizzleTenantStore(pg.db) : new MemoryTenantStore()
      for (const id of ['ws_verified_a', 'ws_verified_b'])
        await store.createWorkspace({
          id,
          name: id,
          baseCurrency: 'RUB',
          timezone: 'UTC',
          locale: 'ru',
          isDemo: false,
          entitlements: MVP_ENTITLEMENTS,
        })
      const at = new Date('2026-11-07T12:00:00Z')
      const runtime = new IntegrationRuntime({
        store,
        vault: new CredentialVault({ keyBase64: Buffer.alloc(32, 7).toString('base64') }),
        now: () => at,
      })
      const connector = createMockCrmConnector(buildDemoDataset({ now: at }).crm)
      const a = await store.forWorkspace('ws_verified_a')
      const b = await store.forWorkspace('ws_verified_b')
      const add = (repo: typeof a, id: string, sourceIdentity: string) =>
        runtime.addConnection(repo, {
          id,
          connector,
          sourceIdentity,
          displayName: id,
          credentials: { accessToken: 'synthetic' },
          actorId: 'owner',
        })
      const attempts = await Promise.allSettled([
        add(a, 'verified_one', 'account:123/dataset:A'),
        add(a, 'verified_dup', 'account:123/dataset:A'),
      ])
      expect(attempts.filter((v) => v.status === 'fulfilled')).toHaveLength(1)
      expect(attempts.filter((v) => v.status === 'rejected')).toHaveLength(1)
      expect(
        (await a.listConnections()).filter((c) => c.health.status !== 'disconnected'),
      ).toHaveLength(1)
      expect((await a.listAudit()).filter((v) => v.action === 'connection_created')).toHaveLength(1)
      await add(a, 'verified_other_dataset', 'account:123/dataset:B')
      // Duplicate semantics win over a potentially exhausted business-slot entitlement.
      await expect(add(a, 'verified_repeat', 'account:123/dataset:B')).rejects.toThrow(
        'Connection already exists',
      )
      await add(b, 'verified_other_workspace', 'account:123/dataset:A')
      const original = (await a.listConnections()).find((c) =>
        c.sourceIdentity?.includes('dataset:A'),
      )!
      const key = original.sourceIdentity
      await expect(
        a.saveConnection({ ...original, sourceIdentity: 'changed' }),
      ).rejects.toMatchObject({ code: 'IMMUTABLE_CONNECTION_FIELD' })
      await runtime.removeConnection(a, original.id, 'owner')
      await add(a, 'verified_reconnected', 'account:123/dataset:A')
      expect((await a.listConnections()).filter((c) => c.sourceIdentity === key)).toHaveLength(2)
      expect(
        (await a.listConnections()).filter((c) => c.health.status !== 'disconnected'),
      ).toHaveLength(2)
    } finally {
      await pg?.close()
    }
  }, 60_000)
})

describe.each(['memory', 'pglite'] as const)('atomic config and credential edits: %s', (kind) => {
  it('rejects mismatched credentials without changing the connection, then commits both together', async () => {
    const pg = kind === 'pglite' ? await createPgliteDb() : null
    try {
      const store = pg ? new DrizzleTenantStore(pg.db) : new MemoryTenantStore()
      await store.createWorkspace({
        id: 'ws_atomic',
        name: 'Atomic',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
      const repo = await store.forWorkspace('ws_atomic')
      const vault = new CredentialVault({ keyBase64: Buffer.alloc(32, 8).toString('base64') })
      const runtime = new IntegrationRuntime({
        store,
        vault,
        now: () => new Date('2026-11-08T12:00:00Z'),
      })
      const connector = createMockCrmConnector(
        buildDemoDataset({ now: new Date('2026-11-08T12:00:00Z') }).crm,
      )
      const created = await runtime.addConnection(repo, {
        id: 'atomic_source',
        connector,
        displayName: 'Original',
        credentials: { token: 'old' },
        actorId: 'owner',
      })
      const previous = await repo.getCredential(created.id)
      expect(previous).toBeDefined()
      const changed = { ...created, displayName: 'Updated' }
      const newEncrypted = vault.seal(
        {
          workspaceId: repo.workspaceId,
          connectionId: created.id,
          providerKey: created.providerKey,
        },
        { token: 'new' },
        '2026-11-08T12:01:00Z',
        previous,
      )
      await expect(
        repo.saveConnectionWithCredential(changed, () => ({
          ...newEncrypted,
          connectionId: 'incorrect_id',
        })),
      ).rejects.toThrow('Credential does not belong to the connection')
      expect((await repo.getConnection(created.id))?.displayName).toBe('Original')
      expect(
        await vault.get(repo, { workspaceId: repo.workspaceId, connectionId: created.id }),
      ).toMatchObject({ token: 'old' })
      if (kind === 'pglite') {
        await expect(
          repo.saveConnectionWithCredential(changed, () => ({
            ...newEncrypted,
            ciphertext: null as unknown as string,
          })),
        ).rejects.toThrow()
        expect((await repo.getConnection(created.id))?.displayName).toBe('Original')
      }
      await repo.saveConnectionWithCredential(changed, () => newEncrypted)
      expect((await repo.getConnection(created.id))?.displayName).toBe('Updated')
      expect(
        await vault.get(repo, { workspaceId: repo.workspaceId, connectionId: created.id }),
      ).toMatchObject({ token: 'new' })
    } finally {
      await pg?.close()
    }
  }, 60_000)
})

describe.each(['memory', 'pglite'] as const)('webhook quota atomicity: %s', (kind) => {
  it('enforces a ten-flow webhook cap when distinct flow keys race', async () => {
    const pg = kind === 'pglite' ? await createPgliteDb() : null
    try {
      const store = pg ? new DrizzleTenantStore(pg.db) : new MemoryTenantStore()
      const workspaceId = 'ws_webhook_quota'
      await store.createWorkspace({
        id: workspaceId,
        name: 'Webhook Quota',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
      const repo = await store.forWorkspace(workspaceId)
      const at = new Date('2026-11-08T12:00:00Z')
      const runtime = new IntegrationRuntime({
        store,
        vault: new CredentialVault({ keyBase64: Buffer.alloc(32, 12).toString('base64') }),
        now: () => at,
      })
      const base = createMockCrmConnector(buildDemoDataset({ now: at }).crm)
      const connector = { ...base, key: 'generic-webhook' }
      const add = (flowKey: string) =>
        runtime.addConnection(repo, {
          connector,
          kind: 'auxiliary',
          displayName: flowKey,
          sourceIdentity: `webhook-preset:generic_webhook:${flowKey}`,
          credentials: { webhookSecret: 'synthetic-only' },
          actorId: 'owner',
          config: { template: 'generic_webhook', flowKey },
        })
      for (let i = 0; i < 9; i += 1) await add(`flow_${i}`)
      const attempts = await Promise.allSettled([add('flow_9'), add('flow_10')])
      expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
      expect(attempts.filter((item) => item.status === 'rejected')).toHaveLength(1)
      const active = (await repo.listConnections()).filter(
        (item) => item.health.status !== 'disconnected',
      )
      expect(active).toHaveLength(10)
      expect(
        (await repo.listAudit()).filter((item) => item.action === 'connection_created'),
      ).toHaveLength(10)
    } finally {
      await pg?.close()
    }
  }, 60_000)
})
