import { MVP_ENTITLEMENTS } from '@aera/domain'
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

describe('workspace documents store parity (migration 0103)', () => {
  const memory = new MemoryTenantStore()
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    const postgres = new DrizzleTenantStore(pg.db)
    for (const store of [memory, postgres])
      for (const id of ['ws_doc_a', 'ws_doc_b']) await store.createWorkspace(workspace(id))
  })

  it('upserts, keeps createdAt, isolates tenants and collections', async () => {
    const postgres = new DrizzleTenantStore(pg.db)
    for (const store of [memory, postgres]) {
      const a = await store.forWorkspace('ws_doc_a')
      const b = await store.forWorkspace('ws_doc_b')
      await a.putWorkspaceDocument({
        workspaceId: 'ws_doc_a',
        collection: 'signal_suppression',
        id: 's1',
        doc: { key: 'stale:r1:st1' },
        createdAt: '2026-11-13T06:00:00.000Z',
        updatedAt: '2026-11-13T06:00:00.000Z',
      })
      await a.putWorkspaceDocument({
        workspaceId: 'ws_doc_a',
        collection: 'signal_suppression',
        id: 's1',
        doc: { key: 'stale:r1:st2' },
        createdAt: '2026-11-13T07:00:00.000Z',
        updatedAt: '2026-11-13T07:00:00.000Z',
      })
      const got = await a.getWorkspaceDocument('signal_suppression', 's1')
      expect(got).toMatchObject({
        doc: { key: 'stale:r1:st2' },
        createdAt: '2026-11-13T06:00:00.000Z',
        updatedAt: '2026-11-13T07:00:00.000Z',
      })
      expect(await a.listWorkspaceDocuments('call_script')).toEqual([])
      expect(await b.listWorkspaceDocuments('signal_suppression')).toEqual([])
      await expect(
        b.putWorkspaceDocument({ ...got!, workspaceId: 'ws_doc_a' }),
      ).rejects.toThrow()
      expect(await a.deleteWorkspaceDocument('signal_suppression', 's1')).toBe(true)
      expect(await a.deleteWorkspaceDocument('signal_suppression', 's1')).toBe(false)
    }
  })
})
