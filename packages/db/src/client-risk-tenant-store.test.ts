import type { Workspace } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createPgliteDb, TeamDrizzleTenantStore } from './index'

const workspace: Workspace = {
  id: 'ws-risk',
  name: 'Risk test',
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru',
  isDemo: false,
  entitlements: {
    maxBusinessConnections: 3,
    maxUsers: 5,
    maxLocations: 3,
    historyDays: 90,
    aiEnabled: false,
    advancedInsights: false,
    exportEnabled: false,
  },
}

describe('client risk production tenant store', () => {
  it('persists workspace rules outside the core workspace row and resets them with null', async () => {
    const pg = await createPgliteDb()
    try {
      const store = new TeamDrizzleTenantStore(pg.db)
      await store.createWorkspace(workspace)
      const repo = await store.forWorkspace(workspace.id)

      const updated = await repo.updateWorkspace({
        clientRiskRules: { overdueDays: 7, npsAtMost: null },
      })
      expect(updated.clientRiskRules).toEqual({ overdueDays: 7, npsAtMost: null })
      expect((await repo.getWorkspace()).clientRiskRules).toEqual({
        overdueDays: 7,
        npsAtMost: null,
      })

      const reset = await repo.updateWorkspace({ clientRiskRules: null })
      expect(reset.clientRiskRules).toBeUndefined()
      expect((await repo.getWorkspace()).clientRiskRules).toBeUndefined()
    } finally {
      await pg.close()
    }
  })
})
