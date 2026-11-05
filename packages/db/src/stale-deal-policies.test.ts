import { MVP_ENTITLEMENTS, type StaleDealPolicy } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const workspace = (id: string) => ({
  id,
  name: id,
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
})

const policy = (defaultDays: number): StaleDealPolicy => ({
  version: 1,
  defaultDays,
  rules: [{ pipelineId: '7', stageId: '142', days: null }],
  keyFields: ['price'],
  recipients: ['user_rop'],
  quietHours: { startHour: 21, endHour: 9 },
})

describe('stale deal policy store parity (migration 0072)', () => {
  let stores: Array<[string, MemoryTenantStore | DrizzleTenantStore]>

  beforeAll(async () => {
    const pg = await createPgliteDb()
    stores = [
      ['memory', new MemoryTenantStore()],
      ['postgres', new DrizzleTenantStore(pg.db)],
    ]
    for (const [, store] of stores)
      for (const id of ['ws_sd_a', 'ws_sd_b']) await store.createWorkspace(workspace(id))
  })

  it('stores, replaces and isolates the policy per workspace', async () => {
    for (const [, store] of stores) {
      const a = await store.forWorkspace('ws_sd_a')
      const b = await store.forWorkspace('ws_sd_b')
      expect(await a.getStaleDealPolicy()).toBeUndefined()
      await a.setStaleDealPolicy({
        policy: policy(10),
        updatedBy: 'u1',
        updatedAt: '2026-11-05T12:00:00.000Z',
      })
      await a.setStaleDealPolicy({
        policy: policy(21),
        updatedBy: 'u2',
        updatedAt: '2026-11-05T13:00:00.000Z',
      })
      expect(await a.getStaleDealPolicy()).toEqual({
        policy: policy(21),
        updatedBy: 'u2',
        updatedAt: '2026-11-05T13:00:00.000Z',
      })
      expect(await b.getStaleDealPolicy()).toBeUndefined()
    }
  })
})
