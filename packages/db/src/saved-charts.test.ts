import { MVP_ENTITLEMENTS, type SavedChart } from '@aera/domain'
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

const chart = (id: string, workspaceId: string, specHash = 'a'.repeat(64)): SavedChart => ({
  id,
  workspaceId,
  ownerUserId: 'user_chart',
  title: 'Выручка по каналам',
  visibility: 'personal',
  origin: 'ask_aera',
  spec: {
    specVersion: 1,
    metricKey: 'verified_paid_revenue',
    groupBy: 'channel',
    periodDays: 30,
    chart: 'bar',
    filter: { connectionId: null, channel: 'yandex / cpc' },
  },
  specHash,
  createdAt: '2026-11-05T12:00:00.000Z',
})

describe('saved chart store parity (migration 0071)', () => {
  const memory = new MemoryTenantStore()
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    const postgres = new DrizzleTenantStore(pg.db)
    for (const store of [memory, postgres])
      for (const id of ['ws_chart_a', 'ws_chart_b']) await store.createWorkspace(workspace(id))
  })

  it('round-trips, isolates tenants and enforces one row per owner spec in postgres', async () => {
    const postgres = new DrizzleTenantStore(pg.db)
    for (const store of [memory, postgres]) {
      const a = await store.forWorkspace('ws_chart_a')
      const b = await store.forWorkspace('ws_chart_b')
      const saved = chart(`${store === memory ? 'mem' : 'pg'}_1`, 'ws_chart_a')
      await a.insertSavedChart(saved)
      expect(await a.listSavedCharts()).toEqual([saved])
      expect(await a.getSavedChart(saved.id)).toEqual(saved)
      expect(await b.listSavedCharts()).toEqual([])
      expect(await b.getSavedChart(saved.id)).toBeUndefined()
      expect(await b.deleteSavedChart(saved.id)).toBe(false)
      await expect(b.insertSavedChart(chart('cross', 'ws_chart_a'))).rejects.toThrow()
      expect(await a.deleteSavedChart(saved.id)).toBe(true)
      expect(await a.listSavedCharts()).toEqual([])
    }
    const repo = await postgres.forWorkspace('ws_chart_a')
    await repo.insertSavedChart(chart('pg_dup_1', 'ws_chart_a', 'b'.repeat(64)))
    await expect(
      repo.insertSavedChart(chart('pg_dup_2', 'ws_chart_a', 'b'.repeat(64))),
    ).rejects.toThrow()
  })
})
