import { buildDemoDataset, createMockCrmConnector } from '@aera/connector-mock'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { defineCapabilities, EntitlementError, MVP_ENTITLEMENTS } from '@aera/domain'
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

const PAYMENT_ONLY = defineCapabilities({
  payments: true,
  verifiedRevenue: true,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
})

describe.each(['memory', 'pglite'] as const)('payment-only sources take no slot: %s', (kind) => {
  it('a Start plan adds a CRM and payment sources, but never a second CRM', async () => {
    const pg = kind === 'pglite' ? await createPgliteDb() : null
    try {
      const store = pg ? new DrizzleTenantStore(pg.db) : new MemoryTenantStore()
      await store.createWorkspace({
        id: 'ws_start_plan',
        name: 'Synthetic Start plan',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'en',
        isDemo: false,
        entitlements: { ...MVP_ENTITLEMENTS, maxBusinessConnections: 1 },
      })
      const repo = await store.forWorkspace('ws_start_plan')
      const at = new Date('2026-12-01T12:00:00Z')
      const runtime = new IntegrationRuntime({
        store,
        vault: new CredentialVault({ keyBase64: Buffer.alloc(32, 7).toString('base64') }),
        now: () => at,
      })
      const crm = createMockCrmConnector(buildDemoDataset({ now: at }).crm)
      const bank = { ...crm, key: 'synthetic-bank', capabilities: PAYMENT_ONLY }
      const add = (id: string, connector: typeof crm) =>
        runtime.addConnection(repo, {
          id,
          connector,
          displayName: id,
          credentials: { accessToken: 'synthetic' },
          actorId: 'owner',
        })

      // The bank comes first: the stored count must skip it so the CRM still fits.
      const paid = await add('bank', bank)
      const first = await add('crm_first', crm)
      // A second payment-only source needs no slot either, even on a full plan.
      const paidAgain = await add('acquiring', bank)
      expect([paid.kind, first.kind, paidAgain.kind]).toEqual(['business', 'business', 'business'])
      // Payment-only sources keep ordinary business positions.
      expect([paid.position, first.position, paidAgain.position]).toEqual([1, 2, 3])

      const refused = add('crm_second', crm)
      await expect(refused).rejects.toBeInstanceOf(EntitlementError)
      await expect(refused).rejects.toThrow(/limit reached \(1\/1\)/)
      expect(await repo.getConnection('crm_second')).toBeUndefined()

      // The store is the authority, not only the runtime precheck.
      const crmRow = (await repo.getConnection('crm_first'))!
      await expect(
        repo.createConnectionBundle({
          connection: { ...crmRow, id: 'crm_direct', position: 99 },
          credential: {
            workspaceId: 'ws_start_plan',
            connectionId: 'crm_direct',
            providerKey: crmRow.providerKey,
            keyVersion: 1,
            iv: 'iv',
            tag: 'tag',
            ciphertext: 'ciphertext',
            createdAt: at.toISOString(),
            rotatedAt: null,
            expiresAt: null,
          },
          audit: {
            id: 'audit_crm_direct',
            actorId: 'owner',
            action: 'connection_created',
            targetType: 'connection',
            targetId: 'crm_direct',
            at: at.toISOString(),
            details: {},
          },
        }),
      ).rejects.toBeInstanceOf(EntitlementError)

      // Editing a payment-only source into a CRM-like one would bypass the slot check.
      const bankRow = (await repo.getConnection('bank'))!
      await expect(
        repo.saveConnection({
          ...bankRow,
          capabilities: defineCapabilities({ ...PAYMENT_ONLY, leads: true }),
        }),
      ).rejects.toBeInstanceOf(EntitlementError)
      expect((await repo.getConnection('bank'))?.capabilities.leads).toBe(false)

      const active = (await repo.listConnections()).filter(
        (row) => row.health.status !== 'disconnected',
      )
      expect(active.map((row) => row.id).sort()).toEqual(['acquiring', 'bank', 'crm_first'])
    } finally {
      await pg?.close()
    }
  }, 30_000)
})
