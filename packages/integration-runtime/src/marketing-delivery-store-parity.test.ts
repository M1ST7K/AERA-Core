import { TENANT_TABLES, lifecycleEmailAudiences } from '@aera/db'
import { createPgliteDb, DrizzleTenantStore, lifecycleEmailDeliveries } from '@aera/db'
import {
  MVP_ENTITLEMENTS,
  type LifecycleEffect,
  type MarketingEmailDelivery,
  type Workspace,
} from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'

const at = '2026-10-24T00:00:00.000Z'
const effect: LifecycleEffect = {
  id: 'eff_1',
  resourceId: 'mail_1',
  action: 'marketing_email.send',
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  status: 'queued',
  confirmation: 'SEND',
  actorId: 'owner',
  auditId: 'audit',
  providerEventId: null,
  createdAt: at,
}
const delivery: MarketingEmailDelivery = {
  effectId: effect.id,
  resourceId: effect.resourceId,
  contactId: 'ct_1',
  recipient: 'synthetic@example.invalid',
  subject: 'Synthetic',
  body: 'Disposable',
  status: 'queued',
  providerAcceptanceId: null,
  attempts: 0,
  error: null,
  createdAt: at,
  updatedAt: at,
}
const workspace = (id: string): Workspace => ({
  id,
  name: id,
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
  expectedBusinessSources: 1,
})

async function roundTrip(store: TenantStore) {
  await store.createOwnedWorkspace(workspace('ws_1'), 'owner')
  await store.createOwnedWorkspace(workspace('ws_2'), 'owner')
  const a = (await store.forWorkspace('ws_1')).customerLifecycle
  const b = (await store.forWorkspace('ws_2')).customerLifecycle
  await a.saveEmailAudience({ resourceId: 'mail_1', contactIds: ['ct_1', 'ct_2'], updatedAt: at })
  await b.saveEmailAudience({ resourceId: 'mail_1', contactIds: ['ct_other'], updatedAt: at })
  const results = await Promise.all([
    a.enqueueEmail(effect, [delivery]),
    a.enqueueEmail({ ...effect, id: 'eff_duplicate' }, [
      { ...delivery, effectId: 'eff_duplicate' },
    ]),
  ])
  expect(new Set(results.map((row) => row.id)).size).toBe(1)
  const winner = results[0]!
  const rows = await a.listEmailDeliveries(winner.id)
  expect(rows).toHaveLength(1)
  expect(await b.listEmailDeliveries(winner.id)).toEqual([])
  expect(await b.findEffect(effect.idempotencyKey)).toBeUndefined()
  return {
    audience: (await a.getEmailAudience('mail_1'))?.contactIds,
    recipient: rows[0]?.recipient,
    subject: rows[0]?.subject,
    status: rows[0]?.status,
    effects: (await a.listEffects()).length,
  }
}

describe('marketing email storage and migration', () => {
  it('includes both new tables in the shared tenant guard registry', () => {
    expect(TENANT_TABLES).toContain(lifecycleEmailAudiences)
    expect(TENANT_TABLES).toContain(lifecycleEmailDeliveries)
  })
  it('fresh migrations, concurrency and tenant scoping agree with memory', async () => {
    const pg = await createPgliteDb()
    try {
      expect(await roundTrip(new DrizzleTenantStore(pg.db))).toEqual(
        await roundTrip(new MemoryTenantStore()),
      )
      await expect(
        pg.db.insert(lifecycleEmailDeliveries).values({
          ...delivery,
          workspaceId: 'ws_1',
          contactId: 'ct_bad',
          status: 'accepted',
          providerAcceptanceId: '',
        }),
      ).rejects.toThrow()
    } finally {
      await pg.close()
    }
  })
})
