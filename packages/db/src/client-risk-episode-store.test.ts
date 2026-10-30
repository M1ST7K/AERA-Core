import type { ClientRef, Workspace } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  DrizzleClientRiskEpisodeStore,
  MemoryClientRiskEpisodeStore,
  TeamDrizzleTenantStore,
  type ClientRiskEpisodeStore,
} from './index'

const ref: ClientRef = { type: 'company', id: 'company-1' }
const workspace: Workspace = {
  id: 'ws-risk-episode',
  name: 'Risk episode test',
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

async function expectEpisodeSequence(store: ClientRiskEpisodeStore, workspaceId: string) {
  const first = await store.transition(workspaceId, ref, true, '2026-10-30T10:00:00.000Z')
  const same = await store.transition(workspaceId, ref, true, '2026-10-30T10:05:00.000Z')
  const recovered = await store.transition(workspaceId, ref, false, '2026-10-30T10:10:00.000Z')
  const second = await store.transition(workspaceId, ref, true, '2026-10-30T10:15:00.000Z')

  expect(first).toEqual({ episode: 1, active: true, entered: true })
  expect(same).toEqual({ episode: 1, active: true, entered: false })
  expect(recovered).toEqual({ episode: 1, active: false, entered: false })
  expect(second).toEqual({ episode: 2, active: true, entered: true })

  await store.finishSweep(workspaceId, [], '2026-10-30T10:20:00.000Z')
  const third = await store.transition(workspaceId, ref, true, '2026-10-30T10:25:00.000Z')
  expect(third).toEqual({ episode: 3, active: true, entered: true })
}

describe('client risk episode store', () => {
  it('tracks continuous risk and recurrence in memory', async () => {
    await expectEpisodeSequence(new MemoryClientRiskEpisodeStore(), 'ws-memory')
  })

  it('persists continuous risk and recurrence in PostgreSQL', async () => {
    const pg = await createPgliteDb()
    try {
      const tenants = new TeamDrizzleTenantStore(pg.db)
      await tenants.createWorkspace(workspace)
      await expectEpisodeSequence(new DrizzleClientRiskEpisodeStore(pg.db), workspace.id)
    } finally {
      await pg.close()
    }
  })
})
