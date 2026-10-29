import { buildDemoDataset, createMockCrmConnector } from '@aera/connector-mock'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { IntegrationRuntime } from './runtime'
import { CredentialVault } from './vault'

describe.each(['memory', 'pglite'] as const)('removed business source slots: %s', (kind) => {
  it('frees a removed slot without erasing history or allowing stale reactivation', async () => {
    const pg = kind === 'pglite' ? await createPgliteDb() : null
    try {
      const store = pg ? new DrizzleTenantStore(pg.db) : new MemoryTenantStore()
      await store.createWorkspace({
        id: 'ws_removed_slot',
        name: 'Synthetic slots',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'en',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
      const repo = await store.forWorkspace('ws_removed_slot')
      const at = new Date('2026-10-24T12:00:00Z')
      const runtime = new IntegrationRuntime({
        store,
        vault: new CredentialVault({ keyBase64: Buffer.alloc(32, 7).toString('base64') }),
        now: () => at,
      })
      const connector = createMockCrmConnector(buildDemoDataset({ now: at }).crm)
      const add = (id: string) =>
        runtime.addConnection(repo, {
          id,
          connector,
          displayName: id,
          credentials: { accessToken: 'synthetic' },
          actorId: 'owner',
        })
      const max = MVP_ENTITLEMENTS.maxBusinessConnections
      for (let i = 0; i < max; i++) await add(`seed_${i}`)
      await expect(add('blocked_before_removal')).rejects.toThrow(/limit/)
      const stale = (await repo.getConnection('seed_0'))!
      await runtime.removeConnection(repo, stale.id, 'owner')
      expect(await repo.getCredential(stale.id)).toBeUndefined()
      expect((await repo.getConnection(stale.id))?.health.status).toBe('disconnected')
      const replacement = await add('replacement')
      expect(replacement.position).toBe(max + 1)
      await expect(repo.saveConnection(stale)).rejects.toMatchObject({
        code: 'CONNECTION_DISCONNECTED',
      })
      await expect(add('blocked_after_replacement')).rejects.toThrow(/limit/)
      expect(
        (await repo.listConnections()).filter((row) => row.health.status !== 'disconnected'),
      ).toHaveLength(max)
      expect(
        (await repo.listAudit()).filter((row) => row.action === 'connection_removed'),
      ).toHaveLength(1)
      expect(await repo.getConnection('blocked_after_replacement')).toBeUndefined()
    } finally {
      await pg?.close()
    }
  }, 30_000)
})
