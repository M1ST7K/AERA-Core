import { emptyAnalyticsViewState, MVP_ENTITLEMENTS, type AnalyticsView } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const workspace = {
  id: 'ws_analytics_views',
  name: 'Analytics views',
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
}

function view(id: string, isDefault: boolean): AnalyticsView {
  return {
    id,
    workspaceId: workspace.id,
    ownerUserId: 'user_views',
    name: id,
    visibility: 'personal',
    isDefault,
    version: 1,
    state: emptyAnalyticsViewState(),
    createdAt: '2026-10-22T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
  }
}

describe('analytics view store parity', () => {
  const memory = new MemoryTenantStore()
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    await memory.createWorkspace(workspace)
    await new DrizzleTenantStore(pg.db).createWorkspace(workspace)
  })

  it('round-trips a default view on memory and postgres', async () => {
    const postgres = new DrizzleTenantStore(pg.db)
    for (const store of [memory, postgres]) {
      const repo = await store.forWorkspace(workspace.id)
      await repo.insertAnalyticsView(view(`${store === memory ? 'mem' : 'pg'}_a`, true))
      await repo.insertAnalyticsView(view(`${store === memory ? 'mem' : 'pg'}_b`, true))
      const rows = await repo.listAnalyticsViews()
      const defaults = rows.filter((row) => row.isDefault)
      expect(defaults).toHaveLength(1)
      expect(defaults[0]?.name.endsWith('_b')).toBe(true)
      const replaced = await repo.replaceAnalyticsView(
        { ...defaults[0]!, name: 'renamed', isDefault: true },
        defaults[0]!.version,
      )
      expect(replaced).not.toBe('conflict')
      if (replaced === 'missing' || replaced === 'conflict') throw new Error('replace failed')
      expect(replaced.name).toBe('renamed')
      expect(replaced.version).toBe(defaults[0]!.version + 1)
      expect(await repo.replaceAnalyticsView(replaced, 1)).toBe('conflict')
    }
  })
})
