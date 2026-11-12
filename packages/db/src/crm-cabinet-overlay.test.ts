import { emptyNativeRecordsState } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { DrizzleCabinetOverlay } from './crm-records-bridge'
import { createPgliteDb } from './index'
import { crmCabinetState } from './crm-schema'
import * as s from './schema'

describe('cabinet overlay', () => {
  it('reuses the parsed document until the stored row changes', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_cache',
        name: 'Cache',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      const overlay = new DrizzleCabinetOverlay(pg.db as never)
      expect(await overlay.load('ws_cache')).toBeNull()
      const state = { ...emptyNativeRecordsState(), views: [] }
      await overlay.save('ws_cache', state)
      const first = await overlay.load('ws_cache')
      expect(await overlay.load('ws_cache')).toBe(first)

      // Another process saved a newer document: the next load reads it.
      await pg.db
        .update(crmCabinetState)
        .set({
          document: { ...state, crmSync: { records: '2026-11-12T00:00:00.000Z' } },
          updatedAt: '2026-11-12T10:00:00.000Z',
        })
        .where(eq(crmCabinetState.workspaceId, 'ws_cache'))
      const fresh = (await overlay.load('ws_cache')) as { crmSync?: { records?: string } }
      expect(fresh).not.toBe(first)
      expect(fresh.crmSync?.records).toBe('2026-11-12T00:00:00.000Z')
    } finally {
      await pg.close()
    }
  })
})
